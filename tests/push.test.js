'use strict';

// A push between two catalogs, each in its own process: the local one
// exports what its owner published, the hosted one ingests it. Checks that
// the host recomputes every hash, never changes a version, writes nothing
// when it refuses, follows withdrawals and keeps lineage.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const CATALOG = path.resolve(__dirname, '../packages/catalog');

// Run `body` against the catalog in `home`; `input` is available as INPUT,
// and whatever the body returns is printed as JSON.
function inCatalog(home, body, input = null) {
  const script = path.join(home, `run-${Date.now()}-${Math.random().toString(16).slice(2)}.cjs`);
  fs.writeFileSync(script, `
    const assert = require('node:assert/strict');
    const { open } = require(${JSON.stringify(CATALOG)});
    const owner = { ark_actor_id: 'local:owner', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
    const guest = { ark_actor_id: 'anonymous', store_id: 1, role: 'GUEST', rank: 0, source: 'test' };
    const INPUT = ${JSON.stringify(input)};
    (async () => {
      const catalog = await open({ home: ${JSON.stringify(home)}, log: () => {} });
      const ark = (action, payload, ctx = owner) => catalog.dispatch({ action, payload }, ctx).then(r => r.data);
      const out = await (async () => { ${body} })();
      process.stdout.write(JSON.stringify(out ?? null));
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `);
  const out = execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, HOME: os.homedir() } });
  return JSON.parse(out);
}

function homes(t) {
  const make = () => fs.mkdtempSync(path.join(os.tmpdir(), 'memtown-push-'));
  const local = make();
  const hosted = make();
  t.after(() => [local, hosted].forEach(h => fs.rmSync(h, { recursive: true, force: true })));
  return { local, hosted };
}

test('a push lands verified, again changes nothing, and new revisions follow', (t) => {
  const { local, hosted } = homes(t);
  const pkg = inCatalog(local, `
    const { sample } = await catalog.init(owner);
    await catalog.publish(owner, sample.id, { publisher: 'Pusher' });
    return catalog.export(owner);
  `);
  const [listing] = pkg.listings;
  assert.equal(listing.versions.length, 1);

  const first = inCatalog(hosted, `
    const r = await catalog.ingest(owner, INPUT);
    const again = await catalog.ingest(owner, INPUT);
    const got = (await catalog.get(guest, INPUT.listings[0].origin_id)).version;
    return { r, again, got, browse: (await catalog.browse(guest)).results };
  `, pkg);
  assert.equal(first.r.created_versions, 1);
  assert.equal(first.again.created_versions, 0, 'pushing again is harmless');
  assert.equal(first.again.unchanged_versions, 1);
  assert.equal(first.got.verified, true);
  assert.equal(first.got.publisher, 'Pusher');
  assert.equal(first.got.body, listing.versions[0].body);
  assert.deepEqual(first.browse.map(b => b.origin_id), [listing.origin_id]);

  const next = inCatalog(local, `
    const [entry] = (await catalog.list(owner)).entries;
    await ark('artifact.update', { artifact_id: entry.id, body: 'Revised.' });
    await catalog.publish(owner, entry.id);
    return catalog.export(owner);
  `);
  const second = inCatalog(hosted, `
    const r = await catalog.ingest(owner, INPUT);
    const id = INPUT.listings[0].origin_id;
    return { r, latest: (await catalog.get(guest, id)).version, first: (await catalog.get(guest, id, { revision: 1 })).version, lineage: (await catalog.lineage(guest, id)).versions };
  `, next);
  assert.equal(second.r.created_versions, 1);
  assert.equal(second.latest.revision, 2);
  assert.equal(second.latest.body, 'Revised.');
  assert.equal(second.first.content_hash, listing.versions[0].content_hash, 'revision 1 unchanged');
  assert.equal(second.latest.supersedes, second.lineage[1].version_id);
});

test('the host recomputes hashes and never changes a version; a refused push writes nothing', (t) => {
  const { local, hosted } = homes(t);
  const pkg = inCatalog(local, `
    const { sample } = await catalog.init(owner);
    await catalog.publish(owner, sample.id);
    return catalog.export(owner);
  `);
  const tampered = structuredClone(pkg);
  tampered.listings[0].versions[0].body = 'not what was published';

  const conflicting = structuredClone(pkg);
  conflicting.listings[0].versions[0].body = 'different';
  conflicting.listings[0].versions[0].content_hash = require(CATALOG).hashOf(conflicting.listings[0].versions[0]);

  const r = inCatalog(hosted, `
    const [pkg, tampered, conflicting] = INPUT;
    await assert.rejects(catalog.ingest(owner, tampered), { status: 400, code: 'INTEGRITY_FAILED' });
    const afterRefusal = (await ark('artifact.search', { artifact_type: 'memtown_listing', limit: 10 })).artifacts.length;
    await catalog.ingest(owner, pkg);
    await assert.rejects(catalog.ingest(owner, conflicting), { status: 409, code: 'VERSION_CONFLICT' });
    return { afterRefusal, body: (await catalog.get(guest, pkg.listings[0].origin_id)).version.body };
  `, [pkg, tampered, conflicting]);
  assert.equal(r.afterRefusal, 0, 'nothing written by the refused push');
  assert.equal(r.body, pkg.listings[0].versions[0].body, 'the published version kept its content');
});

test('withdrawals follow, without the content; lineage pins point at hosted listings', (t) => {
  const { local, hosted } = homes(t);
  const pkg = inCatalog(local, `
    const { catalog: cat } = await catalog.init(owner);
    const entry = async (title, body) => (await ark('artifact.create', { artifact_type: 'note', title, body, ark_id: cat.id })).artifact;
    const base = await entry('Base', 'flour water');
    const derived = await entry('Derived', 'flour water yeast');
    await ark('artifact.relate', { source_id: derived.id, target_id: base.id, relation_type: 'derived_from' });
    await catalog.publish(owner, base.id);
    await catalog.publish(owner, derived.id);
    return catalog.export(owner);
  `);
  const base = pkg.listings.find(l => l.versions[0].title === 'Base');
  const derived = pkg.listings.find(l => l.versions[0].title === 'Derived');

  const pins = inCatalog(hosted, `
    const r = await catalog.ingest(owner, INPUT);
    const hosted = Object.fromEntries(r.listings.map(l => [l.origin_id, l.id]));
    const v = (await catalog.get(guest, ${JSON.stringify(derived.origin_id)})).version;
    return { hosted, pins: v.derived_from };
  `, pkg);
  assert.deepEqual(pins.pins.map(p => p.listing_id), [pins.hosted[base.origin_id]], 'the pin names the hosted listing');

  const withdrawn = inCatalog(local, `
    await catalog.withdraw(owner, ${JSON.stringify(base.origin_id)});
    return catalog.export(owner);
  `);
  const sent = withdrawn.listings.find(l => l.origin_id === base.origin_id);
  assert.deepEqual(sent, { origin_id: base.origin_id, withdrawn: true, versions: [] }, 'no content for a withdrawn listing');

  const after = inCatalog(hosted, `
    await catalog.ingest(owner, INPUT);
    await assert.rejects(catalog.get(guest, ${JSON.stringify(base.origin_id)}), { status: 404 });
    return (await catalog.browse(guest)).results.map(r => r.origin_id);
  `, withdrawn);
  assert.deepEqual(after, [derived.origin_id]);
});

test('only the owner pushes, and a push has to have the right shape', (t) => {
  const { hosted } = homes(t);
  inCatalog(hosted, `
    const partner = { ...owner, ark_actor_id: 'p', user_id: 2, role: 'PARTNER', rank: 80 };
    for (const ctx of [partner, guest]) await assert.rejects(catalog.ingest(ctx, { listings: [] }), { status: 403 });
    const v = { origin_id: 'v1', revision: 1, entry_type: 'note', title: 't', summary: null, body: 'b', published_at: '2026-01-01T00:00:00Z' };
    v.content_hash = require(${JSON.stringify(CATALOG)}).hashOf(v);
    const bad = [
      {},
      { listings: 'x' },
      { listings: [{ origin_id: 'a,b', versions: [v] }] },
      { listings: [{ origin_id: 'a', versions: [] }] },
      { listings: [{ origin_id: 'a', versions: [{ ...v, revision: 2 }] }] },
      { listings: [{ origin_id: 'a', withdrawn: true, versions: [v] }] },
      { listings: [{ origin_id: 'a', versions: [v] }, { origin_id: 'a', versions: [v] }] },
      { listings: [{ origin_id: 'a', versions: [{ ...v, content_hash: 'md5:x' }] }] },
      { listings: [{ origin_id: 'a', versions: [{ ...v, published_at: 'yesterday' }] }] },
      { listings: [{ origin_id: 'a', versions: [{ ...v, derived_from: [{ listing_id: 'x' }] }] }] },
      { listings: Array.from({ length: 2001 }, (_, i) => ({ origin_id: 'l' + i, versions: [v] })) },
    ];
    for (const pkg of bad) await assert.rejects(catalog.ingest(owner, pkg), { status: 400 }, JSON.stringify(pkg).slice(0, 80));
    assert.equal((await catalog.ingest(owner, { listings: [{ origin_id: 'a', versions: [v] }] })).created_versions, 1);
  `);
});
