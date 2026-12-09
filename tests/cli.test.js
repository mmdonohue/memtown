'use strict';

// The memtown command, run as a user would: a separate process, a fresh
// catalog folder, and an environment with no credentials or network config.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const BIN = path.resolve(__dirname, '../packages/cli/bin/memtown.js');

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memtown-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

// Only what Node needs to run: no API keys, tokens or proxies are passed on.
function memtown(home, ...args) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    env: { PATH: process.env.PATH, HOME: os.homedir(), MEMTOWN_HOME: home },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
}

test('init sets up the catalog with a sample entry; list and show read it', (t) => {
  const home = tempHome(t);

  const before = memtown(home, 'catalog', 'list', '--json');
  assert.equal(before.code, 1);
  assert.equal(before.json().error.code, 'NOT_INITIALIZED', 'a catalog must be set up first');

  const init = memtown(home, 'init', '--json');
  assert.equal(init.code, 0, init.err);
  const { catalog, created, sample } = init.json();
  assert.equal(created, true);
  assert.ok(catalog.id);
  assert.equal(sample.title, 'Welcome to MemTown');
  assert.ok(fs.existsSync(path.join(home, 'catalog.sqlite')), 'stored in the catalog folder');

  const list = memtown(home, 'catalog', 'list', '--json');
  assert.equal(list.code, 0, list.err);
  assert.equal(list.json().catalog.id, catalog.id);
  assert.deepEqual(list.json().entries.map(e => e.id), [sample.id]);

  const show = memtown(home, 'show', sample.id, '--json');
  assert.equal(show.code, 0, show.err);
  const { entry } = show.json();
  assert.equal(entry.id, sample.id);
  assert.match(entry.body, /sample entry/);
  assert.match(entry.content_hash, /^[0-9a-f]{64}$/, 'ARK\'s content hash');
});

test('init is safe to run again: one catalog, one sample entry', (t) => {
  const home = tempHome(t);
  const first = memtown(home, 'init', '--json').json();
  const again = memtown(home, 'init', '--json');
  assert.equal(again.code, 0, again.err);
  assert.equal(again.json().created, false);
  assert.equal(again.json().sample, null);
  assert.equal(again.json().catalog.id, first.catalog.id);
  assert.equal(memtown(home, 'catalog', 'list', '--json').json().entries.length, 1);
});

test('human output: stdout is the answer, ARK\'s startup lines stay off it', (t) => {
  const home = tempHome(t);
  const init = memtown(home, 'init');
  assert.equal(init.code, 0, init.err);
  assert.match(init.out, /^Created the MemTown catalog in .+\.\nAdded a sample entry: \S+ {2}Welcome to MemTown\n$/);
  const list = memtown(home, 'catalog', 'list');
  assert.match(list.out, /^\S+ {2}note {6}Welcome to MemTown\n$/);
  assert.doesNotMatch(init.out + list.out, /ARK Architecture Charter|LLM adapter/);
});

test('errors: unknown id, bad commands', (t) => {
  const home = tempHome(t);
  memtown(home, 'init');

  const missing = memtown(home, 'show', 'no-such-id', '--json');
  assert.equal(missing.code, 1);
  assert.equal(missing.json().error.code, 'NOT_FOUND');
  assert.equal(memtown(home, 'show', 'no-such-id').err, 'memtown: No catalog entry with id no-such-id.\n');

  for (const args of [[], ['bogus'], ['catalog'], ['catalog', 'list', 'extra'], ['show'], ['show', 'a', 'b'], ['init', '--nope'], ['init', '--home']]) {
    const r = memtown(home, ...args);
    assert.equal(r.code, 2, `memtown ${args.join(' ')}`);
    assert.match(r.err, /Usage: memtown/);
  }
  assert.equal(memtown(home, '--help').code, 0);
  assert.equal(memtown(home, '--version').out, '0.0.0\n');
});

test('--home picks the catalog folder over MEMTOWN_HOME', (t) => {
  const home = tempHome(t);
  const other = tempHome(t);
  assert.equal(memtown(home, 'init', '--home', other).code, 0);
  assert.ok(fs.existsSync(path.join(other, 'catalog.sqlite')));
  assert.ok(!fs.existsSync(path.join(home, 'catalog.sqlite')));
});
