'use strict';

// The hosted API as a client sees it: the server in its own process (on a
// local SQLite catalog standing in for the hosted database), the owner
// publishing locally and pushing with the CLI, and visitors reading over
// HTTP. Checks public and private access, the owner token, bounds, rate
// limits and cache headers.

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const SERVER = path.resolve(__dirname, '../apps/api/server.js');
const CLI = path.resolve(__dirname, '../packages/cli/bin/memtown.js');
const TOKEN = crypto.randomBytes(32).toString('hex');
const TOKEN_SHA256 = crypto.createHash('sha256').update(TOKEN).digest('hex');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memtown-api-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startServer(t, extraEnv = {}) {
  const home = tempDir(t);
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, HOME: os.homedir(), MEMTOWN_HOME: home, PORT: '0', MEMTOWN_OWNER_TOKEN_SHA256: TOKEN_SHA256, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', c => {
      out += c;
      const line = out.split('\n')[0];
      if (out.includes('\n')) resolve(line.trim());
    });
    child.on('exit', code => reject(new Error(`server exited ${code}`)));
    setTimeout(() => reject(new Error('server did not start')), 30_000).unref();
  });
}

function memtown(home, env, ...args) {
  const r = spawnSync(process.execPath, [CLI, ...args, '--json'], {
    env: { PATH: process.env.PATH, HOME: os.homedir(), MEMTOWN_HOME: home, ...env }, encoding: 'utf8', timeout: 60_000,
  });
  return { code: r.status, json: () => JSON.parse(r.stdout), err: r.stderr };
}

// A local catalog with one published entry, pushed to the server.
async function publishedAndPushed(t, base) {
  const local = tempDir(t);
  const { sample } = memtown(local, {}, 'init').json();
  const secret = memtown(local, {}, 'catalog', 'list').json().entries[0];
  assert.equal(secret.id, sample.id);
  memtown(local, {}, 'publish', sample.id, '--publisher', 'API Test');
  const pushed = memtown(local, { MEMTOWN_PUSH_TOKEN: TOKEN }, 'push', '--to', base);
  assert.equal(pushed.code, 0, pushed.err);
  return { local, sample, pushed: pushed.json() };
}

const get = (base, p, init) => fetch(`${base}${p}`, init).then(async r => ({ status: r.status, headers: r.headers, body: await r.json().catch(() => null) }));

test('an intentionally published entry is readable over HTTP; nothing private is', async (t) => {
  const base = await startServer(t);
  const { local, sample, pushed } = await publishedAndPushed(t, base);
  assert.equal(pushed.created_versions, 1);
  const hostedId = pushed.listings[0].id;

  const list = await get(base, '/v1/artifacts');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.results.map(r => r.id), [hostedId]);
  assert.match(list.headers.get('cache-control'), /s-maxage=60/);
  assert.equal(list.headers.get('access-control-allow-origin'), '*');

  const one = await get(base, `/v1/artifacts/${hostedId}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.version.verified, true);
  assert.equal(one.body.version.publisher, 'API Test');
  assert.equal((await get(base, `/v1/artifacts/${pushed.listings[0].origin_id}`)).status, 200, 'the local listing id works too');
  assert.equal((await get(base, `/v1/artifacts/${sample.id}`)).status, 404, 'the private entry itself is not reachable');
  assert.equal((await get(base, `/v1/artifacts/${hostedId}?revision=1`)).body.version.revision, 1);
  assert.equal((await get(base, `/v1/artifacts/${hostedId}/lineage`)).body.versions.length, 1);
  assert.deepEqual((await get(base, '/v1/artifacts?q=sample%20entry')).body.results.map(r => r.id), [hostedId]);

  // Something private in the local catalog never reaches the host.
  const entryRes = memtown(local, {}, 'show', sample.id);
  assert.equal(entryRes.code, 0);
  const missing = await get(base, '/v1/artifacts/00000000-0000-0000-0000-000000000000');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store', 'errors are not cached');

  memtown(local, {}, 'withdraw', sample.id);
  memtown(local, { MEMTOWN_PUSH_TOKEN: TOKEN }, 'push', '--to', base);
  assert.equal((await get(base, `/v1/artifacts/${hostedId}`)).status, 404, 'withdrawn is gone');
  assert.deepEqual((await get(base, '/v1/artifacts')).body.results, []);
});

test('only the owner token pushes', async (t) => {
  const base = await startServer(t);
  const post = (headers, body = '{"listings":[]}') => get(base, '/v1/push', { method: 'POST', headers, body });
  assert.equal((await post({ 'Content-Type': 'application/json' })).status, 401);
  assert.equal((await post({ 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token-0123456789' })).status, 401);
  assert.equal((await post({ 'Content-Type': 'application/json', Authorization: `Basic ${TOKEN}` })).status, 401);
  assert.equal((await post({ 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` })).status, 200);

  const local = tempDir(t);
  memtown(local, {}, 'init');
  const noToken = memtown(local, {}, 'push', '--to', base);
  assert.equal(noToken.code, 1);
  assert.equal(noToken.json().error.code, 'NO_TOKEN');
  const insecure = memtown(local, { MEMTOWN_PUSH_TOKEN: TOKEN }, 'push', '--to', 'http://example.com');
  assert.equal(insecure.json().error.code, 'INSECURE_REMOTE', 'the token never goes over plain http to another host');
});

test('a server with no owner token configured refuses every push', async (t) => {
  const base = await startServer(t, { MEMTOWN_OWNER_TOKEN_SHA256: '' });
  const r = await get(base, '/v1/push', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: '{}' });
  assert.equal(r.status, 503);
  assert.equal(r.body.error.code, 'PUSH_DISABLED');
});

test('bounds: methods, routes, bodies, inputs', async (t) => {
  const base = await startServer(t);
  const auth = { Authorization: `Bearer ${TOKEN}` };
  assert.equal((await get(base, '/v1/artifacts', { method: 'POST' })).status, 405);
  assert.equal((await get(base, '/v1/push')).status, 405);
  assert.equal((await get(base, '/v1/nope')).status, 404);
  assert.equal((await get(base, '/elsewhere')).status, 404);
  assert.equal((await get(base, '/v1/push', { method: 'POST', headers: { ...auth, 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await get(base, '/v1/push', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{nope' })).status, 400);
  const big = JSON.stringify({ listings: [], pad: 'x'.repeat(4_100_000) });
  assert.equal((await get(base, '/v1/push', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: big })).status, 413);
  assert.equal((await get(base, `/v1/artifacts?q=${'q'.repeat(201)}`)).body.error.code, 'QUERY_TOO_LONG');
  assert.equal((await get(base, '/v1/artifacts?limit=500')).body.error.code, 'INVALID_LIMIT');
  assert.equal((await get(base, '/v1/artifacts/abc?revision=x')).body.error.code, 'INVALID_REVISION');
  assert.equal((await get(base, '/v1/artifacts/a%2Cb')).body.error.code, 'INVALID_ID');
  assert.equal((await get(base, '/v1/artifacts/%E0%A4%A')).status, 400);
  assert.equal((await get(base, '/v1/health')).body.ok, true);
});

test('rate limits answer 429 with Retry-After', async (t) => {
  const base = await startServer(t, { MEMTOWN_READS_PER_MINUTE: '3' });
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await get(base, '/v1/health')).status);
  assert.deepEqual(codes.slice(0, 3), [200, 200, 200]);
  const limited = await get(base, '/v1/health');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('the web page is served', async (t) => {
  const base = await startServer(t);
  const res = await fetch(base);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<title>MemTown<\/title>/);
});
