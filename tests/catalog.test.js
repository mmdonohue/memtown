'use strict';

// @memtown/catalog through ARK's governed dispatch, as a separate process
// that loads ARK as a dependency: capabilities by rank, the ledger, and the
// catalog's boundary inside the ARK store.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const CATALOG = path.resolve(__dirname, '../packages/catalog');

function runScript(t, body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memtown-catalog-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const script = path.join(home, 'check.cjs');
  fs.writeFileSync(script, `
    const assert = require('node:assert/strict');
    const { open } = require(${JSON.stringify(CATALOG)});
    const owner = { ark_actor_id: 'local:owner', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
    const as = (rank, role) => ({ ...owner, ark_actor_id: 'local:' + role, rank, role });
    (async () => {
      const catalog = await open({ home: ${JSON.stringify(home)}, log: () => {} });
      ${body}
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `);
  execFileSync(process.execPath, [script], { stdio: 'pipe', timeout: 30_000, env: { PATH: process.env.PATH, HOME: os.homedir() } });
}

test('capabilities: the local catalog is its owner\'s to set up and to read', (t) => {
  runScript(t, `
    await assert.rejects(catalog.init(as(80, 'PARTNER')), { status: 403, code: 'CAPABILITY_DENIED' });
    const { catalog: made } = await catalog.init(owner);
    assert.ok(made.id);
    assert.equal((await catalog.list(owner)).entries.length, 1);
    await assert.rejects(catalog.list(as(80, 'PARTNER')), { status: 403 }, 'not staff');
    await assert.rejects(catalog.list(as(10, 'USER')), { status: 403 }, 'not a signed-in user');
    await assert.rejects(catalog.list(as(0, 'GUEST')), { status: 403 }, 'not a guest');
    await assert.rejects(catalog.show(as(0, 'GUEST'), 'x'), { status: 403 });
  `);
});

test('each MemTown action leaves an ARK ledger entry under its own name', (t) => {
  runScript(t, `
    const result = await catalog.dispatch({ action: 'memtown.init', payload: {} }, owner);
    assert.equal(result.ok, true);
    const { data } = await catalog.dispatch({ action: 'ledger.get', payload: { ledger_id: result.meta.ledger_id } }, owner);
    assert.equal(data.ledger.action, 'memtown.init');
  `);
});

test("show reads only the catalog's entries, not other artifacts in the same ARK store", (t) => {
  runScript(t, `
    await catalog.init(owner);
    const outside = await catalog.dispatch({ action: 'artifact.create', payload: { artifact_type: 'note', title: 'Private note', body: 'not for the catalog', skip_default_placement: true } }, owner);
    assert.equal(outside.ok, true);
    await assert.rejects(catalog.show(owner, outside.data.artifact.id), { status: 404, code: 'NOT_FOUND' });
    const { entries } = await catalog.list(owner);
    assert.ok(!entries.some(e => e.id === outside.data.artifact.id), 'and list leaves it out');
    await assert.rejects(catalog.show(owner, '  '), { status: 400, code: 'ID_REQUIRED' });
  `);
});

test('a process opens one catalog', (t) => {
  runScript(t, `
    await assert.rejects(open({ home: require('node:os').tmpdir() + '/memtown-other', log: () => {} }), /already opened the catalog/);
    assert.equal(await open({ home: catalog.home, log: () => {} }), catalog, 'the same one again is fine');
  `);
});
