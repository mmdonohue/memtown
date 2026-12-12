'use strict';

// Push: how what an owner published locally reaches a hosted catalog.
//
// memtown.export (local, owner) packages the local catalog's listings and
// their versions. memtown.ingest (hosted, owner) takes that package and
// records it with the same artifacts and relations publishing uses: a
// listing per local listing, and a version per revision.
//
// The hosted side trusts nothing it can check. Every version's hash is
// recomputed from its content. A revision already on the host must match
// exactly, since versions never change. All of that is checked before
// anything is written, so a refused push writes nothing. A withdrawn listing
// is sent without its content, and the host takes it out of discovery too.
// Media references must be https on a host the catalog allows, and a
// collection's members must be listings in the push or already here, at the
// revisions it names.

const P = require('./publish');

const { fail, call, hashOf, representation, LISTING, VERSION } = P;

const LIMITS = { listings: 2000, versions: 100, title: 500, summary: 2000, body: 200_000, publisher: 80, pins: 20, media: 50, members: 2000 };
const HASH = /^sha256:[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,100}$/;

// ── Package shape ───────────────────────────────────────────────────────────

function bad(message) { return fail(400, 'INVALID_PUSH', message); }

function str(v, max, name, { nullable = true } = {}) {
  if (v == null && nullable) return null;
  if (typeof v !== 'string' || v.length > max) throw bad(`${name} must be text of at most ${max} characters`);
  return v;
}

function checkMedia(list, at, mediaHosts) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > LIMITS.media) throw bad(`${at}.media must be a list of at most ${LIMITS.media}`);
  return list.map((m, k) => {
    const mat = `${at}.media[${k}]`;
    if (!m || typeof m !== 'object') throw bad(`${mat} must be an object`);
    let url;
    try { url = new URL(m.url); } catch { throw bad(`${mat}.url is not a URL`); }
    if (url.protocol !== 'https:') throw bad(`${mat}.url must be https`);
    if (mediaHosts && !mediaHosts.has(url.hostname)) throw fail(400, 'MEDIA_HOST_NOT_ALLOWED', `${mat}.url is on ${url.hostname}, which this catalog doesn't serve images from`);
    if (m.content_hash != null && (typeof m.content_hash !== 'string' || !/^(sha256:)?[0-9a-f]{64}$/.test(m.content_hash))) throw bad(`${mat}.content_hash is not a sha256 hash`);
    return P.mediaRef(m);
  });
}

function checkMembers(list, at) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > LIMITS.members) throw bad(`${at}.members must be a list of at most ${LIMITS.members}`);
  return list.map((m, k) => {
    if (!m || typeof m.key !== 'string' || !ID.test(m.key) || !Number.isInteger(m.revision) || m.revision < 1
        || (m.parent != null && (typeof m.parent !== 'string' || !ID.test(m.parent)))) {
      throw bad(`${at}.members[${k}] must be { key, revision, parent }`);
    }
    return { key: m.key, revision: m.revision, parent: m.parent ?? null };
  });
}

function checkPackage(pkg, { mediaHosts = null } = {}) {
  if (!pkg || typeof pkg !== 'object' || !Array.isArray(pkg.listings)) throw bad('a push is { listings: [...] }');
  if (pkg.listings.length > LIMITS.listings) throw bad(`at most ${LIMITS.listings} listings per push`);
  const seen = new Set();
  return pkg.listings.map((l, i) => {
    const at = `listings[${i}]`;
    if (!l || typeof l !== 'object') throw bad(`${at} must be an object`);
    if (typeof l.origin_id !== 'string' || !ID.test(l.origin_id)) throw bad(`${at}.origin_id is not a valid id`);
    if (seen.has(l.origin_id)) throw bad(`${at}.origin_id appears twice`);
    seen.add(l.origin_id);
    if (l.key != null && (typeof l.key !== 'string' || !ID.test(l.key))) throw bad(`${at}.key is not a valid id`);
    const withdrawn = l.withdrawn === true;
    const versions = Array.isArray(l.versions) ? l.versions : [];
    if (withdrawn && versions.length) throw bad(`${at} is withdrawn, so it carries no versions`);
    if (!withdrawn && !versions.length) throw bad(`${at} has no versions`);
    if (versions.length > LIMITS.versions) throw bad(`${at} has more than ${LIMITS.versions} versions`);
    const checked = versions.map((v, j) => {
      const vat = `${at}.versions[${j}]`;
      if (!v || typeof v !== 'object') throw bad(`${vat} must be an object`);
      if (v.revision !== j + 1) throw bad(`${vat}.revision must be ${j + 1}: revisions run 1, 2, 3… in order`);
      if (typeof v.origin_id !== 'string' || !ID.test(v.origin_id)) throw bad(`${vat}.origin_id is not a valid id`);
      if (typeof v.content_hash !== 'string' || !HASH.test(v.content_hash)) throw bad(`${vat}.content_hash is not a sha256 hash`);
      const rep = {
        entry_type: str(v.entry_type, 100, `${vat}.entry_type`, { nullable: false }),
        title: str(v.title, LIMITS.title, `${vat}.title`),
        summary: str(v.summary, LIMITS.summary, `${vat}.summary`),
        body: str(v.body, LIMITS.body, `${vat}.body`),
        media: checkMedia(v.media, vat, mediaHosts),
        members: checkMembers(v.members, vat),
        cover: v.cover == null ? null : str(v.cover, 100, `${vat}.cover`),
      };
      if (hashOf(rep) !== v.content_hash) throw fail(400, 'INTEGRITY_FAILED', `${vat} does not match its content hash`);
      if (typeof v.published_at !== 'string' || Number.isNaN(Date.parse(v.published_at))) throw bad(`${vat}.published_at is not a date`);
      const pins = Array.isArray(v.derived_from) ? v.derived_from : [];
      if (pins.length > LIMITS.pins) throw bad(`${vat} has more than ${LIMITS.pins} derived_from entries`);
      return {
        ...rep,
        revision: v.revision,
        origin_id: v.origin_id,
        content_hash: v.content_hash,
        published_at: new Date(v.published_at).toISOString(),
        publisher: str(v.publisher ?? 'anonymous', LIMITS.publisher, `${vat}.publisher`, { nullable: false }),
        origin_ledger_id: v.ledger_id == null ? null : str(v.ledger_id, 100, `${vat}.ledger_id`),
        derived_from: pins.map((d, k) => {
          if (!d || typeof d.listing_id !== 'string' || !ID.test(d.listing_id) || !Number.isInteger(d.revision) || d.revision < 1
              || typeof d.content_hash !== 'string' || !HASH.test(d.content_hash)) {
            throw bad(`${vat}.derived_from[${k}] must be { listing_id, revision, content_hash }`);
          }
          return { listing_id: d.listing_id, revision: d.revision, content_hash: d.content_hash };
        }),
      };
    });
    return { origin_id: l.origin_id, key: l.key ?? null, withdrawn, versions: checked };
  });
}

async function setVisibility(dispatch, ctx, ids, visibility) {
  for (const id of ids) await call(dispatch, ctx, 'artifact.update', { artifact_id: id, context: { visibility } });
}

function actions(dispatch, { requireCatalog, mediaHosts = null }) {
  return {
    // The local catalog's listings, ready to push. A withdrawn listing goes
    // without its content: only the fact that it is withdrawn.
    'memtown.export': {
      capability: 'memtown.publish',
      async handler(ctx) {
        const catalog = await requireCatalog(ctx);
        const { artifacts = [] } = await call(dispatch, ctx, 'artifact.search', {
          artifact_type: LISTING, context: { memtown_catalog: catalog.id }, limit: 100,
        });
        const listings = [];
        for (const row of artifacts) {
          if (!P.isListed(row)) { listings.push({ origin_id: row.id, withdrawn: true, versions: [] }); continue; }
          const versions = (await P.versionsOf(dispatch, ctx, row)).reverse().map(({ row: v, meta }) => ({
            origin_id: v.id,
            revision: meta.revision,
            ...representation({ ...v, entry_type: meta.entry_type, media: meta.media, members: meta.members, cover: meta.cover }),
            content_hash: meta.content_hash,
            published_at: meta.published_at,
            publisher: meta.publisher,
            ledger_id: meta.ledger_id || null,
            derived_from: meta.derived_from || [],
          }));
          listings.push({ origin_id: row.id, key: row.context?.memtown_key || null, withdrawn: false, versions });
        }
        return { data: { listings } };
      },
    },

    // Record a pushed package on this (hosted) catalog. Unchanged revisions
    // are skipped, so pushing again is harmless.
    'memtown.ingest': {
      capability: 'memtown.publish',
      async handler(ctx, payload = {}) {
        const pkg = checkPackage(payload, { mediaHosts });

        // Read and check everything first; write nothing until all of it passes.
        const plan = [];
        for (const l of pkg) {
          const listing = await P.listingByOrigin(dispatch, ctx, l.origin_id);
          const existing = listing ? await P.versionsOf(dispatch, ctx, listing) : [];
          const byRevision = new Map(existing.map(v => [v.meta.revision, v]));
          for (const v of l.versions) {
            const have = byRevision.get(v.revision);
            if (have && have.meta.content_hash !== v.content_hash) {
              throw fail(409, 'VERSION_CONFLICT', `Revision ${v.revision} of ${l.origin_id} is already published here with different content; versions never change.`);
            }
          }
          if (existing.length > l.versions.length && !l.withdrawn) {
            throw fail(409, 'VERSION_CONFLICT', `${l.origin_id} has ${existing.length} revisions here but only ${l.versions.length} in the push.`);
          }
          plan.push({ l, listing, byRevision });
        }

        // Every member a collection names: a listing in this push at that
        // revision, or one here already that has it.
        const pushed = new Map(pkg.filter(l => !l.withdrawn && l.key).map(l => [l.key, new Set(l.versions.map(v => v.revision))]));
        for (const l of pkg) {
          for (const v of l.versions) {
            for (const m of v.members) {
              if (pushed.get(m.key)?.has(m.revision)) continue;
              const here = await P.listingFor(dispatch, ctx, m.key);
              const has = here ? (await P.versionsOf(dispatch, ctx, here)).some(x => x.meta.revision === m.revision) : false;
              if (!has) throw fail(409, 'MEMBER_MISSING', `Revision ${v.revision} of ${l.origin_id} names ${m.key} r${m.revision}, which is neither in this push nor published here.`);
            }
          }
        }

        // Hosted ids for every listing in the push, so derived_from pins can
        // point at them.
        const hostedId = new Map();
        for (const step of plan) {
          if (!step.listing && !step.l.withdrawn) {
            const latest = step.l.versions[step.l.versions.length - 1];
            ({ artifact: step.listing } = await call(dispatch, ctx, 'artifact.create', {
              artifact_type: LISTING, title: latest.title, summary: latest.summary, visibility: 'private',
              context: { memtown_origin: step.l.origin_id, ...(step.l.key ? { memtown_key: step.l.key } : {}) },
              metadata: { memtown: { entry_type: latest.entry_type, latest_revision: 0 } },
              skip_default_placement: true,
            }));
          }
          if (step.listing) hostedId.set(step.l.origin_id, step.listing.id);
        }
        const pinTo = async originId => hostedId.get(originId) || (await P.listingByOrigin(dispatch, ctx, originId))?.id || null;

        const result = { listings: [], created_versions: 0, unchanged_versions: 0 };
        for (const { l, listing, byRevision } of plan) {
          if (!listing) continue; // withdrawn before it was ever pushed: nothing here to withdraw
          const wasListed = P.isListed(listing);
          let previous = null;
          let created = 0;
          for (const v of l.versions) {
            const have = byRevision.get(v.revision);
            if (have) { previous = have.row.id; result.unchanged_versions++; continue; }
            const pins = [];
            for (const d of v.derived_from) {
              const id = await pinTo(d.listing_id);
              if (id) pins.push({ ...d, listing_id: id });
            }
            const meta = {
              revision: v.revision, entry_type: v.entry_type, content_hash: v.content_hash,
              ...(v.media.length ? { media: v.media } : {}),
              ...(v.members.length ? { members: v.members } : {}),
              ...(v.cover != null ? { cover: v.cover } : {}),
              published_at: v.published_at, publisher: v.publisher,
              ledger_id: ctx.ledger_id || null,
              origin: { version_id: v.origin_id, ledger_id: v.origin_ledger_id },
              supersedes: previous, derived_from: pins,
            };
            const { artifact } = await call(dispatch, ctx, 'artifact.create', {
              artifact_type: VERSION, title: v.title, summary: v.summary, body: v.body,
              visibility: l.withdrawn ? 'private' : 'public',
              context: { memtown_listing: listing.id, memtown_origin: v.origin_id },
              metadata: { memtown: meta },
              skip_default_placement: true,
            });
            await call(dispatch, ctx, 'artifact.relate', { source_id: listing.id, target_id: artifact.id, relation_type: 'contains', order_index: v.revision });
            if (previous) await call(dispatch, ctx, 'artifact.relate', { source_id: artifact.id, target_id: previous, relation_type: 'supersedes' });
            previous = artifact.id;
            created++;
          }
          result.created_versions += created;

          const listed = !l.withdrawn;
          if (listed !== wasListed) {
            const versions = await P.versionsOf(dispatch, ctx, listing);
            await setVisibility(dispatch, ctx, versions.map(v => v.row.id), listed ? 'public' : 'private');
          }
          const latest = l.versions[l.versions.length - 1];
          const { artifact: updated } = await call(dispatch, ctx, 'artifact.update', {
            artifact_id: listing.id,
            ...(latest ? { title: latest.title, summary: latest.summary } : {}),
            context: {
              visibility: listed ? 'public' : 'private', ...(l.key ? { memtown_key: l.key } : {}),
              ...(latest ? { memtown_collection: latest.entry_type === 'ark' ? 'yes' : null } : {}),
            },
            metadata: { memtown: {
              ...P.listingMeta(listing),
              ...(latest ? { entry_type: latest.entry_type, latest_revision: latest.revision } : {}),
              withdrawn_at: listed ? null : (P.listingMeta(listing).withdrawn_at || new Date().toISOString()),
            } },
          });
          result.listings.push({ origin_id: l.origin_id, id: updated.id, listed, created_versions: created });
        }
        return { data: result };
      },
    },
  };
}

module.exports = { actions, checkPackage, LIMITS };
