'use strict';

// The MCP server, run as a client would: a separate process on stdio, a
// fresh catalog folder, and an environment with no credentials.

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const MCP = path.resolve(__dirname, '../packages/mcp/bin/memtown-mcp.js');
const CLI = path.resolve(__dirname, '../packages/cli/bin/memtown.js');
const env = home => ({ PATH: process.env.PATH, HOME: os.homedir(), MEMTOWN_HOME: home });

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memtown-mcp-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

const cli = (home, ...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args, '--json'], { env: env(home), encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

// A published entry to find: the owner sets up and publishes with the CLI.
function published(home) {
  const { sample } = cli(home, 'init');
  const { listing } = cli(home, 'publish', sample.id);
  return { sample, listing };
}

// Start the server; send() writes one raw line, request() waits for its reply.
function server(t, home) {
  const child = spawn(process.execPath, [MCP], { env: env(home), stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const lines = [];
  const waiting = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      lines.push(line);
      const msg = JSON.parse(line); // every stdout line must be a protocol message
      const i = waiting.findIndex(w => w.id === msg.id);
      if (i !== -1) waiting.splice(i, 1)[0].resolve(msg);
    }
  });
  let next = 1;
  const send = raw => child.stdin.write(`${raw}\n`);
  const expect = id => new Promise((resolve, reject) => {
    waiting.push({ id, resolve });
    setTimeout(() => reject(new Error(`no reply to ${id}`)), 30_000).unref();
  });
  const request = (method, params) => {
    const id = next++;
    send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    return expect(id);
  };
  const call = (name, args) => request('tools/call', { name, arguments: args });
  return { request, call, send, expect, lines };
}

async function ready(t, home) {
  const s = server(t, home);
  const init = await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  s.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  return s;
}

test('the tools are read-only discovery, typed in and out', async (t) => {
  const s = await ready(t, tempHome(t));
  const { result } = await s.request('tools/list', {});
  assert.deepEqual(result.tools.map(x => x.name), ['memtown_search', 'memtown_get', 'memtown_lineage']);
  for (const tool of result.tools) {
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.equal(tool.outputSchema.type, 'object', tool.name);
  }
  assert.deepEqual((await s.request('ping', {})).result, {});
});

test('MCP and the CLI give the same answers from the same actions', async (t) => {
  const home = tempHome(t);
  const { listing } = published(home);
  const s = await ready(t, home);

  const search = await s.call('memtown_search', { query: 'sample entry' });
  assert.deepEqual(search.result.structuredContent, cli(home, 'search', 'sample', 'entry', '--public'));
  assert.deepEqual(JSON.parse(search.result.content[0].text), search.result.structuredContent);

  const get = await s.call('memtown_get', { id: listing.id, revision: 1 });
  assert.deepEqual(get.result.structuredContent, cli(home, 'get', listing.id, '--revision', '1', '--public'));
  assert.equal(get.result.structuredContent.version.verified, true);

  const lineage = await s.call('memtown_lineage', { id: listing.id });
  assert.deepEqual(lineage.result.structuredContent, cli(home, 'lineage', listing.id, '--public'));

  // Each tool call went through ARK's governed dispatch: the owner finds it in the ledger.
  const script = path.join(home, 'ledger.cjs');
  fs.writeFileSync(script, `
    const { open } = require(${JSON.stringify(path.resolve(__dirname, '../packages/catalog'))});
    const owner = { ark_actor_id: 'local:owner', user_id: 1, store_id: 1, role: 'ADMIN', rank: 100, source: 'test' };
    open({ home: ${JSON.stringify(home)}, log: () => {} })
      .then(c => c.dispatch({ action: 'ledger.list', payload: { limit: 200 } }, owner))
      .then(r => process.stdout.write(JSON.stringify(r.data.ledger.map(l => l.action))));
  `);
  const r = spawnSync(process.execPath, [script], { env: env(home), encoding: 'utf8', timeout: 30_000 });
  const actions = JSON.parse(r.stdout);
  for (const a of ['memtown.search', 'memtown.get', 'memtown.lineage']) {
    assert.ok(actions.filter(x => x === a).length >= 2, `${a}: one entry from the CLI, one from MCP`);
  }
});

test('a client gets only what is published: no publishing, no private entries', async (t) => {
  const home = tempHome(t);
  const { sample, listing } = published(home);
  const s = await ready(t, home);

  for (const name of ['memtown_publish', 'memtown_withdraw', 'memtown_show', 'memtown_list']) {
    const r = await s.call(name, { id: sample.id });
    assert.equal(r.error.code, -32602, `${name} is not a tool`);
  }
  const entry = await s.call('memtown_get', { id: sample.id });
  assert.equal(entry.result.isError, true);
  assert.equal(entry.result.structuredContent.error.code, 'NOT_FOUND', 'the private entry, by its own id');

  cli(home, 'withdraw', sample.id);
  const gone = await s.call('memtown_get', { id: listing.id });
  assert.equal(gone.result.structuredContent.error.status, 404, 'withdrawn is gone');
  assert.deepEqual((await s.call('memtown_search', { query: 'sample' })).result.structuredContent.results, []);
});

test('malformed messages and arguments get explicit errors, and the server carries on', async (t) => {
  const home = tempHome(t);
  const { listing } = published(home);
  const s = await ready(t, home);

  s.send('{not json');
  assert.equal((await s.expect(null)).error.code, -32700);
  s.send(JSON.stringify({ jsonrpc: '1.0', id: 'old', method: 'ping' }));
  assert.equal((await s.expect('old')).error.code, -32600);
  assert.equal((await s.request('resources/list', {})).error.code, -32601);

  const bad = [
    [{}, /missing argument: query/],
    [{ query: '' }, /query must be 1 to 200/],
    [{ query: 'q'.repeat(201) }, /query must be 1 to 200/],
    [{ query: 42 }, /query must be a string/],
    [{ query: 'x', rank: 100 }, /unknown argument: rank/],
  ];
  for (const [args, message] of bad) {
    const r = await s.call('memtown_search', args);
    assert.equal(r.result.isError, true);
    assert.equal(r.result.structuredContent.error.code, 'INVALID_ARGUMENTS');
    assert.match(r.result.structuredContent.error.message, message);
  }
  for (const revision of [0, 1.5, '1']) {
    const r = await s.call('memtown_get', { id: listing.id, revision });
    assert.equal(r.result.structuredContent.error.code, 'INVALID_ARGUMENTS', String(revision));
  }
  const r = await s.call('memtown_get', { id: 'a,b' });
  assert.equal(r.result.structuredContent.error.code, 'INVALID_ID', 'the catalog checks too');

  assert.equal((await s.call('memtown_get', { id: listing.id })).result.structuredContent.version.revision, 1, 'still answering');
  assert.ok(s.lines.every(line => JSON.parse(line).jsonrpc === '2.0'), 'stdout is protocol only');
});
