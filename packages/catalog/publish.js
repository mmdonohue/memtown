'use strict';

// Publishing: how an owner shares a catalog entry, and how anyone finds,
// retrieves and verifies what was shared.
//
// Built only from ARK artifacts and relations, through ARK's dispatch:
//
//   entry (private, a member of the catalog Ark)
//     <- published from -- listing (memtown_listing, public while listed)
//                             -- contains --> version 1, 2, ... (memtown_version)
//   version n -- supersedes --> version n-1
//   version   -- derived_from --> entry
//
// A version is a copy of the entry's representation (type, title, summary,
// body) at publish time, with a SHA-256 of that representation. Versions are
// never edited: publishing changed content adds the next version, and
// publishing unchanged content returns the current one. Reading a version
// recomputes its hash, so an edited version fails verification instead of
// being served. Only the representation is copied: relations and the
// entry's metadata stay private.
//
// A version may also carry media references (url, content_hash, size) and,
// for a collection, its members: other listings by key and revision. A
// listing's key is the id its content had at the source (an Ark cloned
// from Seravanna keeps its Seravanna ids), else the entry's own id, so the
// same key names it locally, on the host and across re-clones.

const crypto = require('node:crypto');
const { bundle: arkBundle } = require('ark');

const LISTING = 'memtown_listing';
const VERSION = 'memtown_version';
const MAX_QUERY = 200;
const MAX_PUBLISHER = 80;

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const call = (dispatch, ctx, action, payload) => dispatch({ action, payload }, ctx).then(r => r.data);

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'file']);
const nat = v => (Number.isInteger(v) && v >= 0 ? v : null);
const textOr = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null);

// One media reference, every field typed. The hash is the source's claim
// about the bytes; nothing here fetches them.
function mediaRef(m) {
  return {
    media_type: MEDIA_TYPES.has(m?.media_type) ? m.media_type : 'file',
    url: typeof m?.url === 'string' ? m.url : null,
    content_hash: typeof m?.content_hash === 'string' ? m.content_hash : null,
    mime_type: textOr(m?.mime_type, 100),
    width: nat(m?.width), height: nat(m?.height),
    alt: textOr(m?.alt, 1000),
    role: typeof m?.role === 'string' ? m.role.slice(0, 40) : null,
    sort_order: nat(m?.sort_order) ?? 0,
  };
}
const memberRef = m => ({ key: String(m.key), revision: m.revision, parent: m.parent == null ? null : String(m.parent) });

// The published representation and its hash. Keys are fixed and ordered, so
// the same content always hashes the same. A version with no media and no
// members hashes exactly as versions always have.
function representation(a) {
  return {
    entry_type: a.entry_type ?? a.artifact_type,
    title: a.title ?? null,
    summary: a.summary ?? null,
    body: a.body ?? null,
    media: (Array.isArray(a.media) ? a.media : []).map(mediaRef),
    members: (Array.isArray(a.members) ? a.members : []).map(memberRef),
    cover: a.cover == null ? null : String(a.cover),
  };
}
function hashOf(rep) {
  const r = representation(rep);
  const base = [r.entry_type, r.title, r.summary, r.body];
  const extra = r.media.length || r.members.length || r.cover != null
    ? [arkBundle.canonical({ media: r.media, members: r.members, cover: r.cover })] : [];
  const canonical = JSON.stringify([...base, ...extra]);
  return `sha256:${crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

function idArg(payload, name = 'id') {
  const id = typeof payload?.[name] === 'string' ? payload[name].trim() : '';
  if (!id) throw fail(400, 'ID_REQUIRED', `Give the ${name === 'id' ? 'id' : name} of a catalog entry or listing.`);
  if (id.length > 100 || /[\s,()]/.test(id)) throw fail(400, 'INVALID_ID', 'That is not a valid id.');
  return id;
}

function revisionArg(payload) {
  if (payload?.revision == null) return null;
  const n = Number(payload.revision);
  if (!Number.isInteger(n) || n < 1) throw fail(400, 'INVALID_REVISION', 'A revision is a whole number from 1.');
  return n;
}

function publisherArg(payload) {
  if (payload?.publisher == null) return 'anonymous';
  const p = String(payload.publisher).trim();
  if (!p || p.length > MAX_PUBLISHER || /[\u0000-\u001f\u007f]/.test(p)) {
    throw fail(400, 'INVALID_PUBLISHER', `A publisher name is 1 to ${MAX_PUBLISHER} printable characters.`);
  }
  return p;
}

const listingMeta = l => l?.metadata?.memtown || {};
const isListed = l => l?.context?.visibility === 'public' && !listingMeta(l).withdrawn_at;

// The key a listing goes by, which is public: the id its content had at
// the source (a cloned Seravanna Ark's ids are already public there), else
// an opaque hash of the entry's id, which is private and never shown.
const keyOf = entry => {
  const source = entry?.metadata?.provenance?.import?.source_artifact_id;
  if (source) return String(source);
  return `h${crypto.createHash('sha256').update(`memtown-entry:${entry.id}`, 'utf8').digest('hex').slice(0, 40)}`;
};

// The listing for a key, as the caller sees it (the owner sees withdrawn
// ones). Listings from before keys were recorded are found by `entryId`.
async function listingFor(dispatch, ctx, key, entryId = null) {
  const lookups = [key && { memtown_key: key }, entryId && { memtown_entry: entryId }].filter(Boolean);
  for (const context of lookups) {
    const { artifacts = [] } = await call(dispatch, ctx, 'artifact.search', { artifact_type: LISTING, context, limit: 2 });
    if (artifacts[0]) return artifacts[0];
  }
  return null;
}

// A hosted listing by the id it has in the catalog it was pushed from.
async function listingByOrigin(dispatch, ctx, originId) {
  const { artifacts = [] } = await call(dispatch, ctx, 'artifact.search', {
    artifact_type: LISTING, context: { memtown_origin: originId }, limit: 2,
  });
  return artifacts[0] || null;
}

// A listing by id, or on a hosted catalog by its original id too, so the
// same id works locally and hosted. Anything else, or one the caller can't
// see, is not found.
async function getListing(dispatch, ctx, id) {
  let listing;
  try {
    ({ artifact: listing } = await call(dispatch, ctx, 'artifact.get', { artifact_id: id }));
  } catch (err) {
    if (err.status === 404) listing = null;
    else throw err;
  }
  if (!listing || listing.artifact_type !== LISTING) {
    // Its original id (hosted), else its key: the id its content had at the
    // source, so a Seravanna Ark's id finds its collection.
    const other = (await listingByOrigin(dispatch, ctx, id)) || (await listingFor(dispatch, ctx, id));
    if (other) ({ artifact: listing } = await call(dispatch, ctx, 'artifact.get', { artifact_id: other.id }));
  }
  if (!listing || listing.artifact_type !== LISTING || listing.inactive) {
    throw fail(404, 'NOT_FOUND', `No published entry with id ${id}.`);
  }
  return listing;
}

// Rows of one type whose context `key` is any of `values`, in as few
// searches as ARK allows (200 values, 500 rows each). A search that comes
// back full may have been cut short, so it's split and asked again.
const IN_MAX = 200;
const ROWS = 500;
async function searchAny(dispatch, ctx, artifactType, key, values) {
  const out = [];
  const ask = async part => {
    const { artifacts = [] } = await call(dispatch, ctx, 'artifact.search', {
      artifact_type: artifactType, context: { [key]: part }, limit: ROWS, with_body: true,
    });
    if (artifacts.length < ROWS) return out.push(...artifacts);
    if (part.length === 1) throw fail(500, 'TOO_MANY_ROWS', `More than ${ROWS} ${artifactType} rows for one ${key}.`);
    await ask(part.slice(0, part.length / 2));
    await ask(part.slice(part.length / 2));
  };
  const all = [...new Set(values.filter(v => v != null).map(String))];
  for (let i = 0; i < all.length; i += IN_MAX) await ask(all.slice(i, i + IN_MAX));
  return out;
}

const asVersion = v => ({ row: v, meta: v.metadata?.memtown || {} });
const newestFirst = (a, b) => b.meta.revision - a.meta.revision;

// Listings by key, in bulk: key -> listing (as the caller sees it).
async function listingsByKeys(dispatch, ctx, keys) {
  const rows = await searchAny(dispatch, ctx, LISTING, 'memtown_key', keys);
  const out = new Map();
  for (const l of rows) if (!out.has(l.context.memtown_key)) out.set(l.context.memtown_key, l);
  return out;
}

// Versions of many listings, in bulk: listing id -> versions, newest first.
async function versionsByListing(dispatch, ctx, listingIds) {
  const out = new Map(listingIds.map(id => [String(id), []]));
  for (const v of await searchAny(dispatch, ctx, VERSION, 'memtown_listing', listingIds)) {
    out.get(String(v.context.memtown_listing))?.push(asVersion(v));
  }
  for (const list of out.values()) list.sort(newestFirst);
  return out;
}

// A listing's versions, newest first, each checked against its hash.
async function versionsOf(dispatch, ctx, listing) {
  const { artifacts = [] } = await call(dispatch, ctx, 'artifact.search', {
    artifact_type: VERSION, context: { memtown_listing: listing.id }, with_body: true, limit: 100,
  });
  return artifacts
    .map(v => ({ row: v, meta: v.metadata?.memtown || {} }))
    .sort((a, b) => b.meta.revision - a.meta.revision);
}

function versionView(listing, { row, meta }) {
  const rep = representation({ ...row, entry_type: meta.entry_type, media: meta.media, members: meta.members, cover: meta.cover });
  return {
    listing_id: listing.id,
    key: listing.context?.memtown_key || null,
    version_id: row.id,
    revision: meta.revision,
    ...rep,
    content_hash: meta.content_hash,
    verified: hashOf(rep) === meta.content_hash,
    published_at: meta.published_at,
    publisher: meta.publisher,
    evidence: { ark_ledger_id: meta.ledger_id || null },
    supersedes: meta.supersedes || null,
    derived_from: meta.derived_from || [],
  };
}

const listingView = l => ({
  id: l.id,
  key: l.context?.memtown_key || null,
  origin_id: l.context?.memtown_origin || null,
  title: l.title,
  summary: l.summary ?? null,
  entry_type: listingMeta(l).entry_type,
  latest_revision: listingMeta(l).latest_revision,
  listed: isListed(l),
});

// Upstream entries this one was derived from (ARK derived_from relations on
// the entry) that are themselves published, pinned to their current version.
// Unpublished upstream entries are left out, not named.
async function upstream(dispatch, ctx, entryId) {
  const { relations = [] } = await call(dispatch, ctx, 'artifact.get', { artifact_id: entryId });
  const pins = [];
  for (const r of relations.filter(r => r.relation_type === 'derived_from')) {
    const listing = await listingFor(dispatch, ctx, null, r.target_artifact_id);
    if (!listing || !isListed(listing)) continue;
    const [latest] = await versionsOf(dispatch, ctx, listing);
    if (latest) pins.push({ listing_id: listing.id, revision: latest.meta.revision, content_hash: latest.meta.content_hash });
  }
  return pins;
}

async function setVisibility(dispatch, ctx, ids, visibility) {
  for (const id of ids) await call(dispatch, ctx, 'artifact.update', { artifact_id: id, context: { visibility } });
}

// What publishing `rep` under `key` would do, without writing: new,
// changed, unchanged, or relisted (unchanged but withdrawn).
async function planOne(dispatch, ctx, key, rep, entryId = null) {
  const listing = await listingFor(dispatch, ctx, key, entryId);
  const versions = listing ? await versionsOf(dispatch, ctx, listing) : [];
  const latest = versions[0] || null;
  const contentHash = hashOf(rep);
  const status = !latest ? 'new' : latest.meta.content_hash !== contentHash ? 'changed' : isListed(listing) ? 'unchanged' : 'relisted';
  const revision = status === 'new' ? 1 : status === 'changed' ? latest.meta.revision + 1 : latest.meta.revision;
  return { key, listing, versions, latest, contentHash, status, revision };
}

// Publish one representation under its key: the next version if it
// changed, the current one if not, and listed either way.
async function publishOne(dispatch, ctx, { key, entryId, catalogId, rep, publisher, derivedFrom = null, plan = null }) {
  rep = representation(rep);
  const p = plan || await planOne(dispatch, ctx, key, rep, entryId);
  let { listing } = p;
  if (!listing) {
    ({ artifact: listing } = await call(dispatch, ctx, 'artifact.create', {
      artifact_type: LISTING, title: rep.title, summary: rep.summary, visibility: 'private',
      context: { memtown_key: key, memtown_entry: entryId, memtown_catalog: catalogId },
      metadata: { memtown: { entry_type: rep.entry_type, latest_revision: 0 } },
      skip_default_placement: true,
    }));
    await call(dispatch, ctx, 'artifact.relate', { source_id: listing.id, target_id: entryId, relation_type: 'published_from' });
  } else if (listing.context?.memtown_entry !== entryId || !listing.context?.memtown_key) {
    // A re-cloned entry: the listing follows the newest copy.
    await call(dispatch, ctx, 'artifact.update', { artifact_id: listing.id, context: { memtown_key: key, memtown_entry: entryId } });
  }

  const { versions, latest } = p;
  const wasListed = isListed(listing);
  let version = latest;
  let created = false;
  if (!latest || latest.meta.content_hash !== p.contentHash) {
    const revision = (latest?.meta.revision || 0) + 1;
    const meta = {
      revision, entry_type: rep.entry_type, content_hash: p.contentHash,
      ...(rep.media.length ? { media: rep.media } : {}),
      ...(rep.members.length ? { members: rep.members } : {}),
      ...(rep.cover != null ? { cover: rep.cover } : {}),
      published_at: new Date().toISOString(), publisher,
      ledger_id: ctx.ledger_id || null,
      supersedes: latest ? latest.row.id : null,
      derived_from: derivedFrom || await upstream(dispatch, ctx, entryId),
    };
    const { artifact } = await call(dispatch, ctx, 'artifact.create', {
      artifact_type: VERSION, title: rep.title, summary: rep.summary, body: rep.body, visibility: 'public',
      context: { memtown_listing: listing.id },
      metadata: { memtown: meta },
      skip_default_placement: true,
    });
    await call(dispatch, ctx, 'artifact.relate', { source_id: listing.id, target_id: artifact.id, relation_type: 'contains', order_index: revision });
    await call(dispatch, ctx, 'artifact.relate', { source_id: artifact.id, target_id: entryId, relation_type: 'derived_from' });
    if (latest) await call(dispatch, ctx, 'artifact.relate', { source_id: artifact.id, target_id: latest.row.id, relation_type: 'supersedes' });
    version = { row: { ...artifact, body: rep.body }, meta };
    created = true;
  }

  if (!wasListed) await setVisibility(dispatch, ctx, versions.map(v => v.row.id), 'public');
  const { artifact: updated } = await call(dispatch, ctx, 'artifact.update', {
    artifact_id: listing.id, title: rep.title, summary: rep.summary,
    context: { visibility: 'public', memtown_collection: rep.entry_type === 'ark' ? 'yes' : null },
    metadata: { memtown: { ...listingMeta(listing), entry_type: rep.entry_type, latest_revision: version.meta.revision, withdrawn_at: null } },
  });
  return { listing: updated, version, created, relisted: !wasListed && !created && !!latest };
}

// Take a listing out of discovery: it and its versions become private.
async function withdrawListing(dispatch, ctx, listing) {
  if (!isListed(listing)) return { listing, withdrawn: false };
  const versions = await versionsOf(dispatch, ctx, listing);
  await setVisibility(dispatch, ctx, [listing.id, ...versions.map(v => v.row.id)], 'private');
  const { artifact } = await call(dispatch, ctx, 'artifact.update', {
    artifact_id: listing.id,
    metadata: { memtown: { ...listingMeta(listing), withdrawn_at: new Date().toISOString() } },
  });
  return { listing: artifact, withdrawn: true };
}

function actions(dispatch, { requireEntry }) {
  return {
    // Publish one catalog entry, chosen by its owner. Unchanged content
    // returns the current version (and lists it again if it was withdrawn).
    'memtown.publish': {
      capability: 'memtown.publish',
      async handler(ctx, payload = {}) {
        const id = idArg(payload);
        const publisher = publisherArg(payload);
        const { catalog, entry } = await requireEntry(ctx, id);
        if (entry.artifact_type === 'ark') {
          throw fail(409, 'USE_BATCH', 'An Ark publishes as a collection, with its members: memtown publish --batch <id>.');
        }
        const r = await publishOne(dispatch, ctx, {
          key: keyOf(entry), entryId: entry.id, catalogId: catalog.id, rep: entry, publisher,
        });
        return { data: { listing: listingView(r.listing), version: versionView(r.listing, r.version), created: r.created, relisted: r.relisted } };
      },
    },

    // Take a listing out of discovery: it and its versions become private
    // again. Copies anyone already retrieved are not recalled.
    'memtown.withdraw': {
      capability: 'memtown.publish',
      async handler(ctx, payload = {}) {
        const id = idArg(payload);
        let listing = await listingFor(dispatch, ctx, null, id);
        if (!listing) listing = await getListing(dispatch, ctx, id);
        const r = await withdrawListing(dispatch, ctx, listing);
        return {
          data: {
            listing: listingView(r.listing),
            withdrawn: r.withdrawn,
            note: 'Withdrawn from discovery. Copies anyone already retrieved are not recalled.',
          },
        };
      },
    },

    // Keyword search over what is listed: every word must appear in the
    // title, summary or body of a listing's latest version.
    'memtown.search': {
      capability: 'memtown.discover',
      async handler(ctx, payload = {}) {
        const q = typeof payload.query === 'string' ? payload.query.trim() : '';
        if (!q) throw fail(400, 'QUERY_REQUIRED', 'Give something to search for.');
        if (q.length > MAX_QUERY) throw fail(400, 'QUERY_TOO_LONG', `A search is at most ${MAX_QUERY} characters.`);
        const { artifacts = [] } = await call(dispatch, ctx, 'artifact.search', { artifact_type: VERSION, q, limit: 100 });
        const matched = new Map(); // listing id -> revisions that matched
        for (const v of artifacts) {
          const listingId = v.context?.memtown_listing;
          if (!listingId) continue;
          if (!matched.has(listingId)) matched.set(listingId, new Set());
          matched.get(listingId).add(v.metadata?.memtown?.revision);
        }
        const results = [];
        for (const [listingId, revisions] of matched) {
          let listing;
          try { listing = await getListing(dispatch, ctx, listingId); } catch (err) { if (err.status === 404) continue; throw err; }
          if (isListed(listing) && revisions.has(listingMeta(listing).latest_revision)) results.push(listingView(listing));
        }
        return { data: { query: q, results } };
      },
    },

    // One published version (the latest, or a given revision), verified
    // against its hash. A version whose content no longer matches is refused.
    'memtown.get': {
      capability: 'memtown.discover',
      async handler(ctx, payload = {}) {
        const listing = await getListing(dispatch, ctx, idArg(payload));
        const revision = revisionArg(payload);
        const versions = await versionsOf(dispatch, ctx, listing);
        const found = revision == null ? versions[0] : versions.find(v => v.meta.revision === revision);
        if (!found) throw fail(404, 'REVISION_NOT_FOUND', revision == null ? 'This listing has no published version.' : `There is no revision ${revision}.`);
        const version = versionView(listing, found);
        if (!version.verified) throw fail(409, 'INTEGRITY_FAILED', `Revision ${version.revision} does not match its content hash, so it is not served.`);
        return { data: { listing: listingView(listing), version } };
      },
    },

    // What is listed, most recently changed first.
    'memtown.browse': {
      capability: 'memtown.discover',
      async handler(ctx, payload = {}) {
        const limit = payload.limit == null ? 50 : Number(payload.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail(400, 'INVALID_LIMIT', 'A limit is a whole number from 1 to 100.');
        const { artifacts = [] } = await call(dispatch, ctx, 'artifact.search', { artifact_type: LISTING, limit: 100 });
        return { data: { results: artifacts.filter(isListed).slice(0, limit).map(listingView) } };
      },
    },

    // Every version of a listing, newest first, with what each superseded,
    // what it was derived from, and whether it still verifies.
    'memtown.lineage': {
      capability: 'memtown.discover',
      async handler(ctx, payload = {}) {
        const listing = await getListing(dispatch, ctx, idArg(payload));
        const versions = (await versionsOf(dispatch, ctx, listing)).map(v => {
          const { body, ...rest } = versionView(listing, v);
          return rest;
        });
        return { data: { listing: listingView(listing), versions } };
      },
    },
  };
}

module.exports = { actions, hashOf, representation, mediaRef, keyOf, listingFor, listingsByKeys, versionsByListing, planOne, publishOne, withdrawListing, getListing, versionsOf, listingByOrigin, listingMeta, isListed, listingView, versionView, idArg, fail, call, LISTING, VERSION };
