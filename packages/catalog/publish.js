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
// being served. Only the representation is copied: media, relations and the
// entry's metadata stay private.

const crypto = require('node:crypto');

const LISTING = 'memtown_listing';
const VERSION = 'memtown_version';
const MAX_QUERY = 200;
const MAX_PUBLISHER = 80;

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const call = (dispatch, ctx, action, payload) => dispatch({ action, payload }, ctx).then(r => r.data);

// The published representation and its hash. Keys are fixed and ordered, so
// the same content always hashes the same.
function representation(a) {
  return {
    entry_type: a.entry_type ?? a.artifact_type,
    title: a.title ?? null,
    summary: a.summary ?? null,
    body: a.body ?? null,
  };
}
function hashOf(rep) {
  const r = representation(rep);
  const canonical = JSON.stringify([r.entry_type, r.title, r.summary, r.body]);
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

// The listing for an entry, as the owner sees it (withdrawn ones included).
async function listingFor(dispatch, ctx, entryId) {
  const { artifacts = [] } = await call(dispatch, ctx, 'artifact.search', {
    artifact_type: LISTING, context: { memtown_entry: entryId }, limit: 2,
  });
  return artifacts[0] || null;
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
    const byOrigin = await listingByOrigin(dispatch, ctx, id);
    if (byOrigin) ({ artifact: listing } = await call(dispatch, ctx, 'artifact.get', { artifact_id: byOrigin.id }));
  }
  if (!listing || listing.artifact_type !== LISTING || listing.inactive) {
    throw fail(404, 'NOT_FOUND', `No published entry with id ${id}.`);
  }
  return listing;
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
  const rep = representation({ ...row, entry_type: meta.entry_type });
  return {
    listing_id: listing.id,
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
    const listing = await listingFor(dispatch, ctx, r.target_artifact_id);
    if (!listing || !isListed(listing)) continue;
    const [latest] = await versionsOf(dispatch, ctx, listing);
    if (latest) pins.push({ listing_id: listing.id, revision: latest.meta.revision, content_hash: latest.meta.content_hash });
  }
  return pins;
}

async function setVisibility(dispatch, ctx, ids, visibility) {
  for (const id of ids) await call(dispatch, ctx, 'artifact.update', { artifact_id: id, context: { visibility } });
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
        const rep = representation(entry);
        const contentHash = hashOf(rep);

        let listing = await listingFor(dispatch, ctx, entry.id);
        if (!listing) {
          ({ artifact: listing } = await call(dispatch, ctx, 'artifact.create', {
            artifact_type: LISTING, title: rep.title, summary: rep.summary, visibility: 'private',
            context: { memtown_entry: entry.id, memtown_catalog: catalog.id },
            metadata: { memtown: { entry_type: rep.entry_type, latest_revision: 0 } },
            skip_default_placement: true,
          }));
          await call(dispatch, ctx, 'artifact.relate', { source_id: listing.id, target_id: entry.id, relation_type: 'published_from' });
        }

        const versions = await versionsOf(dispatch, ctx, listing);
        const latest = versions[0] || null;
        const wasListed = isListed(listing);
        let version = latest;
        let created = false;
        if (!latest || latest.meta.content_hash !== contentHash) {
          const revision = (latest?.meta.revision || 0) + 1;
          const meta = {
            revision, entry_type: rep.entry_type, content_hash: contentHash,
            published_at: new Date().toISOString(), publisher,
            ledger_id: ctx.ledger_id || null,
            supersedes: latest ? latest.row.id : null,
            derived_from: await upstream(dispatch, ctx, entry.id),
          };
          const { artifact } = await call(dispatch, ctx, 'artifact.create', {
            artifact_type: VERSION, title: rep.title, summary: rep.summary, body: rep.body, visibility: 'public',
            context: { memtown_listing: listing.id },
            metadata: { memtown: meta },
            skip_default_placement: true,
          });
          await call(dispatch, ctx, 'artifact.relate', { source_id: listing.id, target_id: artifact.id, relation_type: 'contains', order_index: revision });
          await call(dispatch, ctx, 'artifact.relate', { source_id: artifact.id, target_id: entry.id, relation_type: 'derived_from' });
          if (latest) await call(dispatch, ctx, 'artifact.relate', { source_id: artifact.id, target_id: latest.row.id, relation_type: 'supersedes' });
          version = { row: { ...artifact, body: rep.body }, meta };
          created = true;
        }

        if (!wasListed) await setVisibility(dispatch, ctx, versions.map(v => v.row.id), 'public');
        const { artifact: updated } = await call(dispatch, ctx, 'artifact.update', {
          artifact_id: listing.id, title: rep.title, summary: rep.summary,
          context: { visibility: 'public' },
          metadata: { memtown: { ...listingMeta(listing), entry_type: rep.entry_type, latest_revision: version.meta.revision, withdrawn_at: null } },
        });
        return { data: { listing: listingView(updated), version: versionView(updated, version), created, relisted: !wasListed && !created && !!latest } };
      },
    },

    // Take a listing out of discovery: it and its versions become private
    // again. Copies anyone already retrieved are not recalled.
    'memtown.withdraw': {
      capability: 'memtown.publish',
      async handler(ctx, payload = {}) {
        const id = idArg(payload);
        let listing = await listingFor(dispatch, ctx, id);
        if (!listing) listing = await getListing(dispatch, ctx, id);
        const wasListed = isListed(listing);
        if (wasListed) {
          const versions = await versionsOf(dispatch, ctx, listing);
          await setVisibility(dispatch, ctx, [listing.id, ...versions.map(v => v.row.id)], 'private');
          ({ artifact: listing } = await call(dispatch, ctx, 'artifact.update', {
            artifact_id: listing.id,
            metadata: { memtown: { ...listingMeta(listing), withdrawn_at: new Date().toISOString() } },
          }));
        }
        return {
          data: {
            listing: listingView(listing),
            withdrawn: wasListed,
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

module.exports = { actions, hashOf, representation, getListing, versionsOf, listingByOrigin, listingMeta, isListed, listingView, versionView, idArg, fail, call, LISTING, VERSION };
