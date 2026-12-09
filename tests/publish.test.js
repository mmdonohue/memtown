'use strict';

// Publishing through ARK's governed dispatch, in a separate process that
// loads ARK as a dependency: what a visitor can and can't retrieve,
// immutable versions, integrity checks, lineage, withdrawal and authority.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const CATALOG = path.resolve(__dirname, '../packages/catalog');

function runScript(t, body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memtown-publish-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const script = path.join(home, 'check.cjs');
  fs.writeFileSync(script, `
    const assert = require('node:assert/strict');
    const { open, hashOf } = require(${JSON.stringify(CATALOG)});
    const owner = { ark_actor_id: 'local:owner', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
    const guest = { ark_actor_id: 'anonymous', store_id: 1, role: 'GUEST', rank: 0, source: 'test' };
    const partner = { ...owner, ark_actor_id: 'local:partner', user_id: 2, role: 'PARTNER', rank: 80 };
    (async () => {
      const catalog = await open({ home: ${JSON.stringify(home)}, log: () => {} });
      const ark = (action, payload, ctx = owner) => catalog.dispatch({ action, payload }, ctx).then(r => r.data);
      const { catalog: cat, sample } = await catalog.init(owner);
      const entry = async (title, body) => (await ark('artifact.create', { artifact_type: 'note', title, body, ark_id: cat.id })).artifact;
      ${body}
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `);
  execFileSync(process.execPath, [script], { stdio: 'pipe', timeout: 60_000, env: { PATH: process.env.PATH, HOME: os.homedir() } });
}

test('an owner publishes; a visitor gets exactly that, verified, and nothing unpublished', (t) => {
  runScript(t, `
    const secret = await entry('Unpublished plan', 'zanzibar private notes');
    const { listing, version, created } = await catalog.publish(owner, sample.id, { publisher: 'Test Publisher' });
    assert.equal(created, true);
    assert.equal(version.revision, 1);

    const got = (await catalog.get(guest, listing.id)).version;
    assert.equal(got.title, sample.title);
    const { artifact: source } = await ark('artifact.get', { artifact_id: sample.id });
    assert.equal(got.body, source.body, 'the published representation');
    assert.equal(got.content_hash, hashOf({ artifact_type: 'note', title: source.title, summary: source.summary, body: source.body }));
    assert.equal(got.verified, true);
    assert.equal(got.publisher, 'Test Publisher');

    assert.deepEqual((await catalog.search(guest, 'sample entry')).results.map(r => r.id), [listing.id]);
    assert.deepEqual((await catalog.search(guest, 'zanzibar')).results, [], 'an unpublished entry is not found');
    assert.deepEqual((await catalog.search(owner, 'zanzibar')).results, [], 'not even by its owner: search is of what is published');
    await assert.rejects(catalog.get(guest, secret.id), { status: 404 });
    await assert.rejects(catalog.get(guest, sample.id), { status: 404 }, 'an entry id is not a listing');
    await assert.rejects(ark('artifact.get', { artifact_id: secret.id }, guest), { status: 404 }, 'nor through ARK');
    await assert.rejects(ark('artifact.get', { artifact_id: sample.id }, guest), { status: 404 }, 'the private source stays private');
  `);
});

test('versions are immutable: unchanged content keeps its version, changes add the next', (t) => {
  runScript(t, `
    const first = await catalog.publish(owner, sample.id);
    const again = await catalog.publish(owner, sample.id);
    assert.equal(again.created, false);
    assert.equal(again.version.version_id, first.version.version_id);

    await ark('artifact.update', { artifact_id: sample.id, body: 'Second draft.' });
    const second = await catalog.publish(owner, sample.id);
    assert.equal(second.created, true);
    assert.equal(second.version.revision, 2);
    assert.equal(second.listing.id, first.listing.id, 'one listing per entry');
    assert.equal(second.version.supersedes, first.version.version_id);

    const latest = (await catalog.get(guest, first.listing.id)).version;
    assert.equal(latest.body, 'Second draft.');
    const pinned = (await catalog.get(guest, first.listing.id, { revision: 1 })).version;
    assert.equal(pinned.content_hash, first.version.content_hash, 'revision 1 is unchanged');
    assert.equal(pinned.body, first.version.body);
    await assert.rejects(catalog.get(guest, first.listing.id, { revision: 3 }), { status: 404, code: 'REVISION_NOT_FOUND' });

    const { versions } = await catalog.lineage(guest, first.listing.id);
    assert.deepEqual(versions.map(v => [v.revision, v.verified]), [[2, true], [1, true]]);
    assert.ok(versions.every(v => !('body' in v)), 'lineage lists versions, not their content');
  `);
});

test('a version edited after publishing fails verification and is not served', (t) => {
  runScript(t, `
    const { listing, version } = await catalog.publish(owner, sample.id);
    await ark('artifact.update', { artifact_id: version.version_id, body: 'tampered' });
    await assert.rejects(catalog.get(guest, listing.id), { status: 409, code: 'INTEGRITY_FAILED' });
    const { versions } = await catalog.lineage(guest, listing.id);
    assert.equal(versions[0].verified, false);
  `);
});

test('lineage: a version pins the published entries its entry was derived from', (t) => {
  runScript(t, `
    const base = await entry('Base recipe', 'flour water salt');
    const derived = await entry('Derived recipe', 'flour water salt yeast');
    const draft = await entry('Unpublished source', 'not shared');
    await ark('artifact.relate', { source_id: derived.id, target_id: base.id, relation_type: 'derived_from' });
    await ark('artifact.relate', { source_id: derived.id, target_id: draft.id, relation_type: 'derived_from' });

    const b = await catalog.publish(owner, base.id);
    const d = await catalog.publish(owner, derived.id);
    assert.deepEqual(d.version.derived_from, [{ listing_id: b.listing.id, revision: 1, content_hash: b.version.content_hash }],
      'the published base, pinned; the unpublished source is left out');
    const { versions } = await catalog.lineage(guest, d.listing.id);
    assert.deepEqual(versions[0].derived_from.map(x => x.listing_id), [b.listing.id]);
  `);
});

test('withdrawal takes a listing out of discovery and says copies are not recalled', (t) => {
  runScript(t, `
    const { listing } = await catalog.publish(owner, sample.id);
    const w = await catalog.withdraw(owner, sample.id);
    assert.equal(w.withdrawn, true);
    assert.match(w.note, /not recalled/);
    await assert.rejects(catalog.get(guest, listing.id), { status: 404 });
    await assert.rejects(catalog.lineage(guest, listing.id), { status: 404 });
    assert.deepEqual((await catalog.search(guest, 'sample entry')).results, []);
    assert.equal((await catalog.withdraw(owner, listing.id)).withdrawn, false, 'by listing id too; already withdrawn');

    const back = await catalog.publish(owner, sample.id);
    assert.equal(back.created, false);
    assert.equal(back.relisted, true);
    assert.equal((await catalog.get(guest, listing.id)).version.revision, 1);
  `);
});

test('authority: only the owner publishes or withdraws, and only catalog entries', (t) => {
  runScript(t, `
    for (const ctx of [partner, guest]) {
      await assert.rejects(catalog.publish(ctx, sample.id), { status: 403, code: 'CAPABILITY_DENIED' }, ctx.role);
      await assert.rejects(catalog.withdraw(ctx, sample.id), { status: 403 }, ctx.role);
    }
    const outside = (await ark('artifact.create', { artifact_type: 'note', title: 'Not in the catalog', body: 'x', skip_default_placement: true })).artifact;
    await assert.rejects(catalog.publish(owner, outside.id), { status: 404, code: 'NOT_FOUND' });

    const { listing } = await catalog.publish(owner, sample.id);
    assert.equal((await catalog.get(partner, listing.id)).version.revision, 1, 'anyone may read what is published');

    const result = await catalog.dispatch({ action: 'memtown.publish', payload: { id: sample.id } }, owner);
    const { data } = await catalog.dispatch({ action: 'ledger.get', payload: { ledger_id: result.meta.ledger_id } }, owner);
    assert.equal(data.ledger.action, 'memtown.publish');
    await ark('artifact.update', { artifact_id: sample.id, body: 'changed' });
    const fresh = await catalog.dispatch({ action: 'memtown.publish', payload: { id: sample.id } }, owner);
    assert.equal(fresh.data.version.evidence.ark_ledger_id, fresh.meta.ledger_id, 'the version records the publish call that made it');
  `);
});

test('malformed input is refused', (t) => {
  runScript(t, `
    const { listing } = await catalog.publish(owner, sample.id);
    await assert.rejects(catalog.publish(owner, '  '), { status: 400, code: 'ID_REQUIRED' });
    await assert.rejects(catalog.get(guest, 'a,b'), { status: 400, code: 'INVALID_ID' });
    await assert.rejects(catalog.get(guest, 'x'.repeat(101)), { status: 400, code: 'INVALID_ID' });
    for (const revision of [0, -1, 1.5, 'x']) {
      await assert.rejects(catalog.get(guest, listing.id, { revision }), { status: 400, code: 'INVALID_REVISION' }, String(revision));
    }
    await assert.rejects(catalog.search(guest, ''), { status: 400, code: 'QUERY_REQUIRED' });
    await assert.rejects(catalog.search(guest, 'q'.repeat(201)), { status: 400, code: 'QUERY_TOO_LONG' });
    for (const publisher of ['', 'p'.repeat(81), 'line\\nbreak']) {
      await assert.rejects(catalog.publish(owner, sample.id, { publisher }), { status: 400, code: 'INVALID_PUBLISHER' });
    }
    assert.deepEqual((await catalog.search(guest, 'sample),or(x')).results, [], 'filter syntax in a search is just text');
  `);
});
