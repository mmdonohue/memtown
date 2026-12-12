'use strict';

// Collections: Arks exported from a source ARK (as Seravanna's `ark export
// --all` does), cloned into a local catalog, published as collections with
// their members and media references, pushed to a hosted catalog, and served
// back as ark-bundle/1 that ARK imports unchanged. Each catalog runs in its
// own process, since ARK runs one runtime per process.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const CATALOG = path.resolve(__dirname, '../packages/catalog');
const HOST = 'media.example';

// Run `body` against the catalog in `home`, opened with `opts`; INPUT is
// available, and the body's return value is printed as JSON.
function inCatalog(home, body, input = null, opts = '{}') {
  const script = path.join(home, `run-${Date.now()}-${Math.random().toString(16).slice(2)}.cjs`);
  fs.writeFileSync(script, `
    const assert = require('node:assert/strict');
    const { open } = require(${JSON.stringify(CATALOG)});
    const Artifact = () => require(require.resolve('ark/domain/Artifact', { paths: [${JSON.stringify(CATALOG)}] }));
    const owner = { ark_actor_id: 'local:owner', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
    const guest = { ark_actor_id: 'anonymous', store_id: 1, role: 'GUEST', rank: 0, source: 'test' };
    const INPUT = ${JSON.stringify(input)};
    (async () => {
      const catalog = await open({ home: ${JSON.stringify(home)}, log: () => {}, ...${opts} });
      const ark = (action, payload, ctx = owner) => catalog.dispatch({ action, payload }, ctx).then(r => r.data);
      const out = await (async () => { ${body} })();
      process.stdout.write(JSON.stringify(out ?? null));
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `);
  const out = execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 120_000, env: { PATH: process.env.PATH, HOME: os.homedir() } });
  return JSON.parse(out);
}

function homes(t, ...names) {
  const out = {};
  for (const n of names) out[n] = fs.mkdtempSync(path.join(os.tmpdir(), `memtown-col-${n}-`));
  t.after(() => Object.values(out).forEach(h => fs.rmSync(h, { recursive: true, force: true })));
  return out;
}

// A source vessel with one public Ark: a public photo with an image, a
// public series with a public piece and a private piece, a private draft,
// and an image whose metadata carries a camera path.
const SOURCE = `
  const note = async (artifact_type, title, visibility) =>
    (await ark('artifact.create', { artifact_type, title, body: title + ' body', visibility, skip_default_placement: true })).artifact.id;
  const arkId = (await ark('ark.create', { title: 'Gallery', summary: 'Things', visibility: 'public' })).ark.id;
  const ids = {
    photo: await note('photo', 'Heron', 'public'),
    series: await note('item', 'Series', 'public'),
    piece: await note('item', 'Piece', 'public'),
    secretPiece: await note('item', 'Secret piece', 'private'),
    draft: await note('note', 'Draft', 'private'),
  };
  for (const id of [ids.photo, ids.series, ids.draft]) await ark('ark.add_artifact', { ark_id: arkId, artifact_id: id });
  // The piece is in the Ark on its own and in the series.
  await ark('ark.add_artifact', { ark_id: arkId, artifact_id: ids.piece });
  for (const id of [ids.piece, ids.secretPiece]) await ark('artifact.relate', { source_id: ids.series, target_id: id, relation_type: 'contains' });
  await ark('ark.update', { ark_id: arkId, metadata: { cover_artifact_id: ids.photo } });
  await Artifact().db.from('artifact_media').insert([
    { artifact_id: ids.photo, media_type: 'image', url: 'https://${HOST}/heron.jpg', mime_type: 'image/jpeg', width: 1200, height: 800, status: 'active', sort_order: 0,
      content_hash: 'a'.repeat(64), metadata: { local_source_path: '/Volumes/CARD/heron.jpg', representation_role: 'working_representation' } },
    { artifact_id: ids.piece, media_type: 'image', url: 'https://${HOST}/piece.jpg', mime_type: 'image/jpeg', status: 'active', sort_order: 0, content_hash: 'b'.repeat(64), metadata: {} },
  ]);
`;
const exportPublic = `return { ids, arkId, bundle: (await ark('ark.export', { ark_id: arkId, public_only: true })).bundle };`;

test('a public Ark clones, publishes as a collection of its public members, and nothing private appears', (t) => {
  const h = homes(t, 'source', 'local');
  const src = inCatalog(h.source, SOURCE + exportPublic);
  const secret = [src.ids.secretPiece, src.ids.draft];

  const local = inCatalog(h.local, `
    await catalog.init(owner);
    const cloned = await catalog.clone(owner, INPUT.bundle);
    const again = await catalog.clone(owner, INPUT.bundle);
    const dry = await catalog.publishBatch(owner, { dry_run: true });
    const listedBeforeApply = (await catalog.collections(guest)).results.length;
    const done = await catalog.publishBatch(owner, { publisher: 'Owner' });
    const redo = await catalog.publishBatch(owner, { dry_run: true });
    const list = await catalog.collections(guest);
    const col = await catalog.collection(guest, INPUT.arkId);
    const bundle = (await catalog.collectionBundle(guest, INPUT.arkId)).bundle;
    let single = null;
    try { await catalog.publish(owner, cloned.ark_id); } catch (e) { single = e.code; }
    return { cloned, again, dry, listedBeforeApply, done, redo, list, col, bundle, single, exported: await catalog.export(owner) };
  `, src);

  assert.equal(local.again.already_cloned, true, 'the same bundle twice is one clone');
  const [d] = local.dry.collections;
  assert.equal(d.status, 'new');
  assert.deepEqual(d.items, { total: 3, new: 3, changed: 0, unchanged: 0, relisted: 0 });
  assert.equal(local.listedBeforeApply, 0, 'a dry run publishes nothing');
  assert.equal(local.single, 'USE_BATCH', 'an Ark only publishes as a collection');
  assert.equal(local.redo.collections[0].status, 'unchanged', 'publishing again changes nothing');
  assert.equal(local.redo.collections[0].items.unchanged, 3);

  const [c] = local.list.results;
  assert.equal(c.key, src.arkId, 'a collection goes by its source Ark id');
  assert.equal(c.member_count, 3);
  assert.equal(c.cover.url, `https://${HOST}/heron.jpg`, "the source's cover");
  const v = local.col.version;
  assert.equal(v.verified, true);
  assert.deepEqual(v.members.map(m => [m.key, m.parent]), [
    [src.ids.photo, null], [src.ids.series, null], [src.ids.piece, null], [src.ids.piece, src.ids.series],
  ], 'direct members stay direct; a series piece is placed under its series too');
  const heron = local.col.members.find(m => m.key === src.ids.photo);
  assert.deepEqual(heron.media, [{ media_type: 'image', url: `https://${HOST}/heron.jpg`, content_hash: 'a'.repeat(64), mime_type: 'image/jpeg', width: 1200, height: 800, alt: null, role: 'working_representation', sort_order: 0 }]);

  const everything = JSON.stringify(local);
  for (const id of secret) assert.ok(!everything.includes(id), 'a private member, and a private child of a public one, appear nowhere');
  assert.ok(!everything.includes('/Volumes/'), 'no file path');

  // The served bundle: ARK's own format and hashing, a private copy on import.
  const b = local.bundle;
  assert.equal(b.scope, 'public');
  assert.equal(b.artifacts.length, 4, 'the Ark and three items, each once');
  assert.equal(b.relations.length, 4);
  assert.equal(b.media.length, 2);
  const imported = inCatalog(fs.mkdtempSync(path.join(h.local, 'fresh-')), `
    const { ark_id } = await ark('ark.import', { bundle: INPUT });
    const got = await ark('ark.get', { ark_id });
    return { title: got.ark.title, members: got.artifacts.map(a => [a.title, (a.children || []).map(c => c.title), a.media.length]) };
  `, b);
  assert.equal(imported.title, 'Gallery');
  assert.deepEqual(imported.members.sort(), [['Heron', [], 1], ['Piece', [], 1], ['Series', ['Piece'], 0]]);
});

test('a re-export follows changes: one item changed, one removed, and the collection moves on', (t) => {
  const h = homes(t, 'source', 'local');
  const first = inCatalog(h.source, SOURCE + exportPublic);
  inCatalog(h.local, `await catalog.init(owner); await catalog.clone(owner, INPUT.bundle); await catalog.publishBatch(owner, {});`, first);

  const second = inCatalog(h.source, `
    const ids = INPUT.ids; const arkId = INPUT.arkId;
    await ark('artifact.update', { artifact_id: ids.photo, body: 'A heron, revised' });
    await ark('artifact.update', { artifact_id: ids.piece, context: { visibility: 'private' } });
    ${exportPublic}
  `, first);

  const r = inCatalog(h.local, `
    const cloned = await catalog.clone(owner, INPUT.bundle);
    const dry = await catalog.publishBatch(owner, { dry_run: true });
    await catalog.publishBatch(owner, {});
    const col = await catalog.collection(guest, INPUT.arkId);
    const heron = (await catalog.lineage(guest, INPUT.ids.photo)).versions.map(v => v.revision);
    let piece = null;
    try { await catalog.get(guest, INPUT.ids.piece); } catch (e) { piece = e.status; }
    const entries = (await catalog.list(owner)).entries.filter(e => e.type === 'ark').length;
    return { cloned, dry, col, heron, piece, entries };
  `, second);

  assert.equal(r.cloned.replaced.length, 1, 'the newer bundle replaces the older copy');
  assert.equal(r.entries, 1);
  const [c] = r.dry.collections;
  assert.equal(c.status, 'changed');
  assert.equal(c.items.changed, 1);
  assert.equal(c.items.unchanged, 1);
  assert.deepEqual(c.withdrawals.map(w => w.title), ['Piece'], 'made private at the source: withdrawn');
  assert.equal(r.col.version.revision, 2);
  assert.deepEqual(r.heron, [2, 1], "the item's listing kept its history across the re-clone");
  assert.equal(r.piece, 404);
});

test('a private bundle clones only when asked, and only what was public at the source publishes', (t) => {
  const h = homes(t, 'source', 'local');
  const src = inCatalog(h.source, SOURCE + `return { ids, arkId, bundle: (await ark('ark.export', { ark_id: arkId })).bundle };`);
  assert.equal(src.bundle.scope, 'owner');
  const r = inCatalog(h.local, `
    await catalog.init(owner);
    let refused = null;
    try { await catalog.clone(owner, INPUT.bundle); } catch (e) { refused = e.code; }
    await catalog.clone(owner, INPUT.bundle, { includePrivate: true });
    const dry = await catalog.publishBatch(owner, { dry_run: true });
    await catalog.publishBatch(owner, {});
    return { refused, dry, col: await catalog.collection(guest, INPUT.arkId), exported: await catalog.export(owner) };
  `, src);
  assert.equal(r.refused, 'PRIVATE_NOT_REQUESTED');
  assert.equal(r.dry.collections[0].items.total, 3);
  const published = JSON.stringify([r.col, r.exported]);
  for (const id of [src.ids.secretPiece, src.ids.draft]) assert.ok(!published.includes(id), 'private at the source: never published');
});

// From production: reads made two queries per item (13 s for a 19-item
// collection on Supabase). They read in bulk now, so the count stays flat.
test('collection reads take a fixed number of queries, however many items', (t) => {
  const h = homes(t, 'source', 'local');
  const src = inCatalog(h.source, SOURCE + `
    for (let i = 0; i < 40; i++) await ark('ark.add_artifact', { ark_id: arkId, artifact_id: await note('photo', 'Extra ' + i, 'public') });
  ` + exportPublic);
  const r = inCatalog(h.local, `
    await catalog.init(owner); await catalog.clone(owner, INPUT.bundle); await catalog.publishBatch(owner, {});
    let n = 0;
    for (const m of ['query', 'findById']) { const orig = Artifact()[m].bind(Artifact()); Artifact()[m] = (...a) => { n++; return orig(...a); }; }
    const count = async fn => { n = 0; const out = await fn(); return { n, out }; };
    const list = await count(() => catalog.collections(guest));
    const page = await count(() => catalog.collection(guest, INPUT.arkId));
    const bundle = await count(() => catalog.collectionBundle(guest, INPUT.arkId));
    return { list: list.n, page: page.n, members: page.out.members.length, bundle: bundle.n, artifacts: bundle.out.bundle.artifacts.length };
  `, src);
  assert.equal(r.members, 44);
  assert.equal(r.artifacts, 44);
  assert.ok(r.list <= 8, `list: ${r.list} queries`);
  assert.ok(r.page <= 10, `page: ${r.page} queries`);
  assert.ok(r.bundle <= 10, `bundle: ${r.bundle} queries`);
});

test('a push carries collections; the host checks media hosts and members before writing anything', (t) => {
  const h = homes(t, 'source', 'local', 'hosted', 'strict');
  const src = inCatalog(h.source, SOURCE + exportPublic);
  const pkg = inCatalog(h.local, `
    await catalog.init(owner); await catalog.clone(owner, INPUT.bundle); await catalog.publishBatch(owner, {});
    return catalog.export(owner);
  `, src);
  const collection = pkg.listings.find(l => l.key === src.arkId);
  assert.ok(collection, 'the collection travels under its key');

  const hosted = inCatalog(h.hosted, `
    const r = await catalog.ingest(owner, INPUT);
    const again = await catalog.ingest(owner, INPUT);
    const col = await catalog.collection(guest, ${JSON.stringify(src.arkId)});
    const bundle = (await catalog.collectionBundle(guest, ${JSON.stringify(src.arkId)})).bundle;
    return { r, again, col, bundle };
  `, pkg, `{ mediaHosts: new Set(['${HOST}']) }`);
  assert.equal(hosted.r.created_versions, 4);
  assert.equal(hosted.again.created_versions, 0);
  assert.equal(hosted.col.version.verified, true);
  assert.equal(hosted.col.members.length, 4);
  assert.equal(hosted.bundle.artifacts.length, 4);

  // A host that serves images from elsewhere refuses, and writes nothing.
  const strict = inCatalog(h.strict, `
    const codes = [];
    for (const p of INPUT) { try { await catalog.ingest(owner, p); codes.push('ok'); } catch (e) { codes.push(e.code); } }
    return { codes, listings: (await catalog.browse(guest)).results.length };
  `, [
    pkg,
    { listings: pkg.listings.filter(l => l.key === src.arkId) },
  ], `{ mediaHosts: new Set(['images.elsewhere']) }`);
  assert.deepEqual(strict.codes, ['MEDIA_HOST_NOT_ALLOWED', 'MEMBER_MISSING']);
  assert.equal(strict.listings, 0);
});
