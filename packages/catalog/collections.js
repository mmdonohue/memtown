'use strict';

// Collections: an Ark published with its members.
//
// memtown.clone brings an ark-bundle/1 (from `ark export`) into the local
// catalog with ark.import and adds the copy as an entry. memtown.publish_batch
// publishes an Ark entry as a collection: each member (and each member's own
// children) as a listing of its own, then the Ark as a listing whose version
// names its members by key and revision. Only what was public at the source
// is published, and a member that left the Ark since the last batch is
// withdrawn.
//
// Reads (open to anyone) list collections, show one with its members, and
// serve one as an ark-bundle/1 document with scope "public", hashed by ARK's
// own rules, so `ark.import` takes it unchanged.

const { bundle: arkBundle } = require('ark');
const P = require('./publish');

const { fail, call, representation, keyOf, planOne, publishOne, withdrawListing, versionsOf, getListing, isListed, listingView, versionView, listingsByKeys, versionsByListing, LISTING } = P;

const MAX_MEMBERS = 2000;

// ── Clone ───────────────────────────────────────────────────────────────────

const cloneOf = ark => ark?.metadata?.memtown?.clone || null;

// Media rows as a version references them: https only. A cloned row keeps
// its source's hash under metadata.source (ARK recomputes a hash only from
// bytes it has), and its display role.
function mediaOf(rows) {
  return (rows || [])
    .filter(m => (m.status || 'active') === 'active' && typeof m.url === 'string' && /^https:\/\//i.test(m.url))
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
    .map(m => P.mediaRef({
      ...m,
      content_hash: m.content_hash || m.metadata?.source?.content_hash || null,
      role: m.metadata?.representation_role || null,
    }));
}

// ── Batch publish ───────────────────────────────────────────────────────────

// Public at the source: everything in a public-scope clone; in a private
// clone (CLI --private), what the source marked public; in an Ark made here,
// what is public here.
function publicAtSource(clone) {
  if (!clone) return a => a.context?.visibility === 'public';
  if (clone.scope === 'public') return () => true;
  const ids = new Set(clone.public_source_ids || []);
  return a => ids.has(keyOf(a));
}

// The collection an Ark entry would publish, and what each part would do.
async function planCollection(dispatch, ctx, entry) {
  const { ark, artifacts = [] } = await call(dispatch, ctx, 'ark.get', { ark_id: entry.id });
  const clone = cloneOf(ark);
  const isPublic = publicAtSource(clone);
  const arkKey = keyOf(ark);
  if (!isPublic(ark)) return { key: arkKey, title: ark.title, skipped: 'not public at the source' };

  // Each item is published once. Its places in the collection are entries:
  // every direct member (parent null), then each member's own children
  // (parent: that member). An item can be both, as a series piece that is
  // also in the Ark on its own.
  const byKey = new Map();
  const take = a => {
    if (!isPublic(a)) return null;
    const key = keyOf(a);
    if (!byKey.has(key)) byKey.set(key, { a, key });
    return key;
  };
  const sorted = [...artifacts].sort((x, y) => (x.order_index ?? 0) - (y.order_index ?? 0));
  const entries = [];
  const placed = new Set();
  const place = (key, parent) => {
    if (!key || placed.has(`${parent}>${key}`)) return;
    placed.add(`${parent}>${key}`);
    entries.push({ key, parent });
  };
  for (const m of sorted) place(take(m), null);
  // A child reached only through a member that isn't public stays out.
  for (const m of sorted) {
    if (!isPublic(m)) continue;
    for (const c of m.children || []) place(take(c), keyOf(m));
  }
  const items = [...byKey.values()];
  const seen = new Set(byKey.keys());
  if (items.length > MAX_MEMBERS) throw fail(409, 'TOO_MANY_MEMBERS', `${ark.title} has more than ${MAX_MEMBERS} members to publish.`);

  for (const it of items) {
    it.rep = representation({ ...it.a, media: mediaOf(it.a.media) });
    it.plan = await planOne(dispatch, ctx, it.key, it.rep, it.a.id);
  }
  const { media: ownMedia = [] } = await call(dispatch, ctx, 'artifact.get', { artifact_id: ark.id });
  const cover = ark.metadata?.cover_artifact_id != null && seen.has(String(ark.metadata.cover_artifact_id))
    ? String(ark.metadata.cover_artifact_id) : null;
  const rep = representation({
    ...ark, entry_type: 'ark', media: mediaOf(ownMedia), cover,
    members: entries.map(e => ({ key: e.key, revision: byKey.get(e.key).plan.revision, parent: e.parent })),
  });
  const plan = await planOne(dispatch, ctx, arkKey, rep, ark.id);

  // Members of the last published version that aren't members now.
  const previous = plan.latest?.meta.members || [];
  const gone = [...new Set(previous.map(m => m.key))].filter(k => !seen.has(k));
  return { key: arkKey, title: ark.title, ark, rep, plan, items, gone };
}

// Listed collections. Their listings carry a context marker, so this is one
// search; a catalog published before the marker existed is scanned instead
// (500 listings at most) until its next publish or push adds it.
async function listedCollections(dispatch, ctx) {
  const search = context => call(dispatch, ctx, 'artifact.search', { artifact_type: LISTING, ...(context ? { context } : {}), limit: 500 })
    .then(r => (r.artifacts || []).filter(l => isListed(l) && P.listingMeta(l).entry_type === 'ark'));
  const marked = await search({ memtown_collection: 'yes' });
  return marked.length ? marked : search(null);
}

// Keys a listed collection still names, other than the ones in `except`.
async function keysInOtherCollections(dispatch, ctx, except) {
  const others = (await listedCollections(dispatch, ctx)).filter(l => !except.has(l.context?.memtown_key));
  const versions = await versionsByListing(dispatch, ctx, others.map(l => l.id));
  const keys = new Set();
  for (const l of others) for (const m of versions.get(l.id)[0]?.meta.members || []) keys.add(m.key);
  return keys;
}

const count = (items, status) => items.filter(it => it.plan.status === status).length;

function preview(c, withdrawals) {
  if (c.skipped) return { key: c.key, title: c.title, skipped: c.skipped };
  return {
    key: c.key, title: c.title, status: c.plan.status, revision: c.plan.revision,
    items: { total: c.items.length, new: count(c.items, 'new'), changed: count(c.items, 'changed'), unchanged: count(c.items, 'unchanged'), relisted: count(c.items, 'relisted') },
    media: c.items.reduce((n, it) => n + it.rep.media.length, c.rep.media.length),
    withdrawals: withdrawals.map(w => ({ key: w.key, title: w.title })),
  };
}

// ── Reads ───────────────────────────────────────────────────────────────────

async function latestVerified(dispatch, ctx, listing, revision = null) {
  const versions = await versionsOf(dispatch, ctx, listing);
  const found = revision == null ? versions[0] : versions.find(v => v.meta.revision === revision);
  if (!found) return null;
  const view = versionView(listing, found);
  return view.verified ? view : null;
}

async function requireCollection(dispatch, ctx, id) {
  const listing = await getListing(dispatch, ctx, id);
  if (P.listingMeta(listing).entry_type !== 'ark') throw fail(404, 'NOT_FOUND', `No published collection with id ${id}.`);
  return listing;
}

// Each member at the revision the collection names, verified, read in bulk
// (a few searches, whatever the size). A member withdrawn since, or one that
// no longer verifies, is left out. Also returns each member's versions, for
// the bundle's history.
async function resolveMembers(dispatch, ctx, members) {
  const listings = await listingsByKeys(dispatch, ctx, members.map(m => m.key));
  const listed = [...listings.values()].filter(isListed);
  const versions = await versionsByListing(dispatch, ctx, listed.map(l => l.id));
  const shown = [];
  for (const m of members) {
    const listing = listings.get(m.key);
    if (!listing || !isListed(listing)) continue;
    const found = versions.get(listing.id).find(v => v.meta.revision === m.revision);
    if (!found) continue;
    const view = versionView(listing, found);
    if (view.verified) shown.push({ ...view, parent: m.parent });
  }
  return { shown, versions };
}

const coverOf = (version, members) => {
  const pick = version.cover && members.find(m => m.key === version.cover);
  const withImage = [pick, ...members].find(m => m?.media.some(x => x.media_type === 'image'));
  return [...version.media, ...(withImage?.media || [])].find(x => x.media_type === 'image') || null;
};

// A published collection as ark-bundle/1. Ids are MemTown's listing ids,
// and timestamps the versions' own, so a revision is always the same bundle.
// History is MemTown's: one event per published revision, no payloads.
async function collectionBundle(dispatch, ctx, listing, version, members, memberVersions) {
  const asArtifact = (id, v) => {
    const a = {
      id, artifact_type: v.entry_type, title: v.title, slug: null, summary: v.summary, body: v.body, status: null,
      metadata: {}, context: { visibility: 'public' }, tag_keys: [], template_id: null, domain_id: null,
      created_at: v.published_at, updated_at: v.published_at, published_at: v.published_at,
    };
    a.content_hash = arkBundle.contentHash(a);
    return a;
  };
  // One artifact per item, however many places it has.
  const unique = [...new Map(members.map(m => [m.listing_id, m])).values()];
  const artifacts = [asArtifact(listing.id, version), ...unique.map(m => asArtifact(m.listing_id, m))];
  const idByKey = new Map(members.map(m => [m.key, m.listing_id]));
  const relations = [];
  const nextIndex = new Map();
  for (const m of members) {
    const source = m.parent == null ? listing.id : idByKey.get(m.parent);
    if (!source) continue;
    const i = nextIndex.get(source) || 0;
    nextIndex.set(source, i + 1);
    relations.push({ source, target: m.listing_id, relation_type: 'contains', order_index: i, metadata: {} });
  }
  const media = [version, ...unique].flatMap((v, i) => v.media.map(x => ({
    artifact_id: i === 0 ? listing.id : v.listing_id,
    media_type: x.media_type, provider: null, url: x.url, thumbnail_url: null, title: null, caption: null, alt: x.alt,
    mime_type: x.mime_type, file_size: null, width: x.width, height: x.height, duration_seconds: null,
    sort_order: x.sort_order, metadata: x.role ? { representation_role: x.role } : {}, content_hash: x.content_hash,
  })));
  const history = [];
  const own = await versionsOf(dispatch, ctx, listing);
  for (const [id, upTo] of [[listing.id, version.revision], ...unique.map(m => [m.listing_id, m.revision])]) {
    const list = id === listing.id ? own : memberVersions.get(id) || [];
    for (const v of [...list].reverse()) {
      if (v.meta.revision > upTo) continue;
      history.push({ artifact_id: id, event_type: 'memtown.published', event_name: `revision ${v.meta.revision}`, payload: {}, related_artifact_id: null, actor: null, created_at: v.meta.published_at });
    }
  }
  const bundle = {
    format: arkBundle.FORMAT, scope: 'public',
    source: { ark_id: listing.id, ark_version: 'memtown', exported_at: version.published_at },
    entry_relations: { [listing.id]: 'contains' },
    artifacts, relations, history, ledger: [], media,
    omitted: { artifacts: 0, relations: 0, references: 0, data_urls: 0 },
  };
  bundle.bundle_hash = arkBundle.bundleHash(bundle);
  return bundle;
}

function revisionArg(payload) {
  if (payload?.revision == null) return null;
  const n = Number(payload.revision);
  if (!Number.isInteger(n) || n < 1) throw fail(400, 'INVALID_REVISION', 'A revision is a whole number from 1.');
  return n;
}

// ── Actions ─────────────────────────────────────────────────────────────────

function actions(dispatch, { requireCatalog, members }) {
  return {
    // One bundle into the local catalog. A private-scope bundle only when
    // asked for (`memtown clone --private`); its contents stay private here.
    // A newer bundle of an Ark cloned before replaces the older copy, and
    // its listings follow, since they go by source ids.
    'memtown.clone': {
      capability: 'memtown.write',
      async handler(ctx, payload = {}) {
        const { bundle, include_private: includePrivate = false } = payload;
        if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) throw fail(400, 'BUNDLE_REQUIRED', 'Give an ark-bundle/1 document.');
        if (bundle.scope !== 'public' && includePrivate !== true) {
          throw fail(400, 'PRIVATE_NOT_REQUESTED', 'This bundle holds private content. Clone it with --private to keep it in this catalog, where it stays private.');
        }
        const catalog = await requireCatalog(ctx);
        const sourceArk = String(bundle.source?.ark_id || '');
        const { ark_id: arkId, already_imported: already } = await call(dispatch, ctx, 'ark.import', { bundle });
        if (already) return { data: { ark_id: arkId, title: null, already_cloned: true, replaced: [] } };

        await call(dispatch, ctx, 'artifact.update', {
          artifact_id: arkId,
          metadata: { memtown: { clone: {
            source_ark_id: sourceArk, bundle_hash: bundle.bundle_hash, scope: bundle.scope === 'public' ? 'public' : 'owner',
            public_source_ids: (bundle.artifacts || []).filter(a => a?.context?.visibility === 'public').map(a => String(a.id)),
            cloned_at: new Date().toISOString(),
          } } },
        });
        const replaced = [];
        for (const old of await members(ctx, catalog)) {
          if (old.artifact_type !== 'ark' || old.id === arkId || cloneOf(old)?.source_ark_id !== sourceArk) continue;
          await call(dispatch, ctx, 'ark.remove_artifact', { ark_id: catalog.id, artifact_id: old.id });
          await call(dispatch, ctx, 'ark.archive', { ark_id: old.id });
          replaced.push(old.id);
        }
        await call(dispatch, ctx, 'ark.add_artifact', { ark_id: catalog.id, artifact_id: arkId });
        const { artifact } = await call(dispatch, ctx, 'artifact.get', { artifact_id: arkId });
        return { data: { ark_id: arkId, title: artifact.title, already_cloned: false, replaced } };
      },
    },

    // Publish Ark entries as collections: one (id), or all of them. With
    // dry_run, only what it would do.
    'memtown.publish_batch': {
      capability: 'memtown.publish',
      async handler(ctx, payload = {}) {
        const catalog = await requireCatalog(ctx);
        const publisher = payload.publisher == null ? 'anonymous' : String(payload.publisher).trim().slice(0, 80) || 'anonymous';
        const id = payload.id == null ? null : String(payload.id);
        const entries = (await members(ctx, catalog)).filter(a => a.artifact_type === 'ark' && (id == null || a.id === id || keyOf(a) === id));
        if (id != null && !entries.length) throw fail(404, 'NOT_FOUND', `No Ark entry with id ${id}.`);

        const plans = [];
        for (const e of entries) plans.push(await planCollection(dispatch, ctx, e));
        const live = plans.filter(c => !c.skipped);
        const keep = new Set(live.flatMap(c => c.items.map(it => it.key)));
        const elsewhere = await keysInOtherCollections(dispatch, ctx, new Set(live.map(c => c.key)));
        for (const c of live) {
          c.withdrawals = [];
          for (const key of c.gone) {
            if (keep.has(key) || elsewhere.has(key)) continue;
            const listing = await P.listingFor(dispatch, ctx, key);
            if (listing && isListed(listing)) c.withdrawals.push({ key, title: listing.title, listing });
          }
        }
        const result = { dry_run: payload.dry_run === true, collections: plans.map(c => preview(c, c.withdrawals || [])) };
        if (result.dry_run) return { data: result };

        for (const c of live) {
          for (const it of c.items) {
            await publishOne(dispatch, ctx, { key: it.key, entryId: it.a.id, catalogId: catalog.id, rep: it.rep, publisher, plan: it.plan });
          }
          // Planned again: a member published just now may have created its listing.
          const plan = await planOne(dispatch, ctx, c.key, c.rep, c.ark.id);
          const r = await publishOne(dispatch, ctx, { key: c.key, entryId: c.ark.id, catalogId: catalog.id, rep: c.rep, publisher, plan, derivedFrom: [] });
          for (const w of c.withdrawals) await withdrawListing(dispatch, ctx, w.listing);
          result.collections.find(p => p.key === c.key).listing_id = r.listing.id;
        }
        return { data: result };
      },
    },

    'memtown.collections': {
      capability: 'memtown.discover',
      async handler(ctx, payload = {}) {
        const limit = payload.limit == null ? 50 : Number(payload.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail(400, 'INVALID_LIMIT', 'A limit is a whole number from 1 to 100.');
        const listings = (await listedCollections(dispatch, ctx)).slice(0, limit);
        const versions = await versionsByListing(dispatch, ctx, listings.map(l => l.id));
        const latest = new Map();
        for (const l of listings) {
          const found = versions.get(l.id)[0];
          const view = found && versionView(l, found);
          if (view?.verified) latest.set(l.id, view);
        }
        // A cover from the collection's own images, else its chosen cover
        // item, else its first items: a few candidates each, all read at once.
        const candidates = new Map();
        for (const v of latest.values()) {
          if (v.media.some(x => x.media_type === 'image')) continue;
          const keys = [...new Set(v.members.map(m => m.key))];
          const order = v.cover ? [v.cover, ...keys.filter(k => k !== v.cover)] : keys;
          candidates.set(v.listing_id, order.slice(0, 6).map(key => v.members.find(m => m.key === key)));
        }
        const { shown } = await resolveMembers(dispatch, ctx, [...candidates.values()].flat());
        const results = [];
        for (const l of listings) {
          const v = latest.get(l.id);
          if (!v) continue;
          const own = v.media.find(x => x.media_type === 'image');
          const from = (candidates.get(l.id) || []).map(c => shown.find(s => s.key === c.key && s.revision === c.revision));
          const cover = own || from.map(s => s?.media.find(x => x.media_type === 'image')).find(Boolean) || null;
          results.push({ ...listingView(l), member_count: new Set(v.members.map(m => m.key)).size, cover });
        }
        return { data: { results } };
      },
    },

    'memtown.collection': {
      capability: 'memtown.discover',
      async handler(ctx, payload = {}) {
        const listing = await requireCollection(dispatch, ctx, P.idArg(payload));
        const version = await latestVerified(dispatch, ctx, listing, revisionArg(payload));
        if (!version) throw fail(404, 'REVISION_NOT_FOUND', 'That revision is not published, or no longer verifies.');
        const { shown } = await resolveMembers(dispatch, ctx, version.members);
        return { data: { listing: listingView(listing), version, cover: coverOf(version, shown), members: shown } };
      },
    },

    'memtown.collection_bundle': {
      capability: 'memtown.discover',
      async handler(ctx, payload = {}) {
        const listing = await requireCollection(dispatch, ctx, P.idArg(payload));
        const version = await latestVerified(dispatch, ctx, listing, revisionArg(payload));
        if (!version) throw fail(404, 'REVISION_NOT_FOUND', 'That revision is not published, or no longer verifies.');
        const { shown, versions } = await resolveMembers(dispatch, ctx, version.members);
        return { data: { bundle: await collectionBundle(dispatch, ctx, listing, version, shown, versions) } };
      },
    },
  };
}

module.exports = { actions, mediaOf, publicAtSource, MAX_MEMBERS };
