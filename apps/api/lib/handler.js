'use strict';

// MemTown's HTTP API: a thin, stateless gateway, like the CLI and the MCP
// server. Every route calls a @memtown/catalog action through ARK's
// dispatch. No catalog logic or storage access lives here.
//
//   GET  /v1/artifacts?q=&limit=        search (with q) or browse what is listed
//   GET  /v1/artifacts/:id?revision=n   one published version, verified
//   GET  /v1/artifacts/:id/lineage      its versions
//   GET  /v1/collections?limit=          published collections (Arks with their members)
//   GET  /v1/collections/:id?revision=n  one collection and its members, verified
//   GET  /v1/collections/:id/bundle      that collection as an ark-bundle/1 document
//   POST /v1/push                       the owner's push (Authorization: Bearer)
//   GET  /v1/health
//
// Reads run as an anonymous visitor. A push runs as the owner only with the
// owner token, checked against its SHA-256 (the server never holds the token
// itself). Responses are JSON; errors are { error: { code, status, message } }.

const crypto = require('node:crypto');

const visitor = () => ({ ark_actor_id: 'anonymous', store_id: 1, role: 'GUEST', rank: 0, source: 'memtown-api' });
const owner = () => ({ ark_actor_id: 'memtown:owner', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'memtown-api' });

const CACHE_OK = 'public, s-maxage=60, stale-while-revalidate=300';

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}
const sendError = (res, status, code, message, headers) => send(res, status, { error: { code, status, message } }, headers);

// Fixed-window counts per client address, per instance. On serverless each
// instance counts on its own, so this bounds bursts, not a global rate.
function rateLimiter({ perMinute, now = Date.now }) {
  const windows = new Map();
  return key => {
    const minute = Math.floor(now() / 60_000);
    const w = windows.get(key);
    if (!w || w.minute !== minute) {
      if (windows.size > 10_000) windows.clear();
      windows.set(key, { minute, count: 1 });
      return 0;
    }
    w.count++;
    return w.count > perMinute ? 60 - Math.floor((now() % 60_000) / 1000) : 0;
  };
}

function clientAddress(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

// The body as text, up to `max` bytes. Past that, the rest is read and
// dropped, so the client gets the 413 rather than a reset connection.
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size <= max) chunks.push(c);
    });
    req.on('end', () => (size > max
      ? reject(Object.assign(new Error('too large'), { tooLarge: true }))
      : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

function tokenMatches(header, expectedHex) {
  const m = /^Bearer ([^\s]{16,512})$/.exec(String(header || ''));
  if (!m) return false;
  const got = crypto.createHash('sha256').update(m[1], 'utf8').digest();
  const want = Buffer.from(expectedHex, 'hex');
  return want.length === got.length && crypto.timingSafeEqual(got, want);
}

// catalog: a promise of an opened @memtown/catalog.
function createHandler({
  catalog,
  ownerTokenSha256 = null,
  readsPerMinute = 120,
  pushesPerMinute = 10,
  // Vercel takes request bodies up to 4.5 MB.
  maxBody = 4_000_000,
  log = (...a) => console.error(...a),
  now = Date.now,
}) {
  if (ownerTokenSha256 != null && !/^[0-9a-f]{64}$/.test(ownerTokenSha256)) {
    throw new Error('The owner token hash must be 64 hex characters (sha256).');
  }
  const readLimit = rateLimiter({ perMinute: readsPerMinute, now });
  const pushLimit = rateLimiter({ perMinute: pushesPerMinute, now });

  async function run(res, fn, { cache = false } = {}) {
    try {
      const data = await fn(await catalog);
      send(res, 200, data, cache ? { 'Cache-Control': CACHE_OK } : {});
    } catch (err) {
      if (err.status && err.status < 500) return sendError(res, err.status, err.code || 'ERROR', err.message);
      log(err);
      sendError(res, 500, 'INTERNAL', 'The catalog could not answer.');
    }
  }

  return async function handler(req, res) {
    let url;
    try { url = new URL(req.url, 'http://memtown.local'); } catch { return sendError(res, 400, 'BAD_URL', 'That is not a valid URL.'); }
    const parts = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
    if (parts[0] !== 'v1') return sendError(res, 404, 'NOT_FOUND', 'No such route.');
    const route = parts.slice(1);
    const cors = { 'Access-Control-Allow-Origin': '*' };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' });
      return res.end();
    }

    // POST /v1/push
    if (route.length === 1 && route[0] === 'push') {
      if (req.method !== 'POST') return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST.', { Allow: 'POST' });
      const wait = pushLimit(clientAddress(req));
      if (wait) return sendError(res, 429, 'RATE_LIMITED', 'Too many pushes; try again shortly.', { 'Retry-After': String(wait) });
      if (!ownerTokenSha256) return sendError(res, 503, 'PUSH_DISABLED', 'This catalog does not accept pushes.');
      if (!tokenMatches(req.headers.authorization, ownerTokenSha256)) {
        return sendError(res, 401, 'UNAUTHORIZED', 'A push needs the owner token.', { 'WWW-Authenticate': 'Bearer' });
      }
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
        return sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON (Content-Type: application/json).');
      }
      let pkg;
      try { pkg = JSON.parse(await readBody(req, maxBody)); } catch (err) {
        if (err.tooLarge) return sendError(res, 413, 'TOO_LARGE', `A push is at most ${maxBody} bytes.`);
        return sendError(res, 400, 'BAD_JSON', 'The body is not valid JSON.');
      }
      return run(res, c => c.ingest(owner(), pkg));
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET.', { Allow: 'GET, HEAD' });
    const wait = readLimit(clientAddress(req));
    if (wait) return sendError(res, 429, 'RATE_LIMITED', 'Too many requests; try again shortly.', { 'Retry-After': String(wait), ...cors });
    Object.entries(cors).forEach(([k, v]) => res.setHeader(k, v));

    if (route.length === 1 && route[0] === 'health') return send(res, 200, { ok: true });

    if (route[0] === 'collections') {
      const q = url.searchParams;
      try { route.forEach((p, i) => { route[i] = decodeURIComponent(p); }); } catch {
        return sendError(res, 400, 'BAD_URL', 'That is not a valid URL.');
      }
      if (q.has('revision') && !/^\d+$/.test(q.get('revision'))) return sendError(res, 400, 'INVALID_REVISION', 'A revision is a whole number from 1.');
      const options = q.has('revision') ? { revision: Number(q.get('revision')) } : {};
      if (route.length === 1) {
        return run(res, c => c.collections(visitor(), q.has('limit') ? { limit: Number(q.get('limit')) } : {}), { cache: true });
      }
      if (route.length === 2) return run(res, c => c.collection(visitor(), route[1], options), { cache: true });
      if (route.length === 3 && route[2] === 'bundle') {
        // The document itself, not wrapped: what `ark.import` takes.
        return run(res, async c => (await c.collectionBundle(visitor(), route[1], options)).bundle, { cache: true });
      }
    }

    if (route[0] === 'artifacts') {
      const q = url.searchParams;
      try { route.forEach((p, i) => { route[i] = decodeURIComponent(p); }); } catch {
        return sendError(res, 400, 'BAD_URL', 'That is not a valid URL.');
      }
      if (route.length === 1) {
        const query = q.get('q');
        const limit = q.has('limit') ? Number(q.get('limit')) : undefined;
        return run(res, c => (query != null ? c.search(visitor(), query) : c.browse(visitor(), limit != null ? { limit } : {})), { cache: true });
      }
      if (route.length === 2) {
        const options = q.has('revision') ? { revision: Number(q.get('revision')) } : {};
        if (q.has('revision') && !/^\d+$/.test(q.get('revision'))) return sendError(res, 400, 'INVALID_REVISION', 'A revision is a whole number from 1.');
        return run(res, c => c.get(visitor(), route[1], options), { cache: true });
      }
      if (route.length === 3 && route[2] === 'lineage') {
        return run(res, c => c.lineage(visitor(), route[1]), { cache: true });
      }
    }
    return sendError(res, 404, 'NOT_FOUND', 'No such route.');
  };
}

module.exports = { createHandler, tokenMatches };
