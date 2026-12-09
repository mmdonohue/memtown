#!/usr/bin/env node
'use strict';

// memtown: the command line for the local MemTown catalog.
//
// A thin gateway. It works out who is calling, hands the request to
// @memtown/catalog (which runs it through ARK's governed dispatch), and
// prints the answer. No catalog logic lives here.

const os = require('node:os');
const { open } = require('@memtown/catalog');
const { version } = require('../package.json');

const USAGE = `Usage: memtown <command> [--json] [--home <dir>]

Commands:
  init                   set up the local catalog (safe to run again)
  catalog list           list the catalog's entries
  show <id>              show one entry
  publish <id>           publish an entry; unchanged content keeps its version
  withdraw <id>          take a published entry out of discovery
  search <words...>      search what is published
  get <id>               show a published entry, verified against its hash
  lineage <id>           list a published entry's versions
  push                   send what you've published to a hosted catalog

Options:
  --json                 print machine-readable JSON
  --home <dir>           the catalog's folder (default: $MEMTOWN_HOME, else ~/.memtown)
  --publisher <name>     publish: the name shown as publisher (default: anonymous)
  --revision <n>         get: a given revision instead of the latest
  --public               search, get, lineage: see only what a visitor sees
  --to <url>             push: the hosted catalog (default: $MEMTOWN_REMOTE)

The push token is read from $MEMTOWN_PUSH_TOKEN, never from arguments.
  -h, --help             show this help
  -v, --version          show the version`;

// The person running memtown on their own machine owns its local catalog.
// This is the CLI's trusted identity boundary: the actor comes from here,
// never from arguments.
function localOwner() {
  return {
    ark_actor_id: `local:${os.userInfo().username}`,
    user_id: 1,
    store_id: 1,
    role: 'ADMIN',
    rank: 100,
    source: 'memtown-cli',
  };
}

// --public: an anonymous visitor, with no identity at all. Only ever less
// authority than the owner, never more.
function visitor() {
  return { ark_actor_id: 'anonymous', store_id: 1, role: 'GUEST', rank: 0, source: 'memtown-cli' };
}

function parse(argv) {
  const args = { json: false, home: undefined, public: false, words: [] };
  const value = (i, name, what) => {
    if (!argv[i + 1]) throw usage(`${name} needs ${what}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--public') args.public = true;
    else if (a === '--home') args.home = value(i++, '--home', 'a folder');
    else if (a.startsWith('--home=')) args.home = a.slice('--home='.length);
    else if (a === '--publisher') args.publisher = value(i++, '--publisher', 'a name');
    else if (a.startsWith('--publisher=')) args.publisher = a.slice('--publisher='.length);
    else if (a === '--revision') args.revision = value(i++, '--revision', 'a number');
    else if (a === '--to') args.to = value(i++, '--to', 'a URL');
    else if (a.startsWith('--to=')) args.to = a.slice('--to='.length);
    else if (a.startsWith('--revision=')) args.revision = a.slice('--revision='.length);
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a === '-v' || a === '--version') args.version = true;
    else if (a.startsWith('-')) throw usage(`Unknown option ${a}`);
    else args.words.push(a);
  }
  return args;
}

function usage(message) {
  return Object.assign(new Error(message), { usage: true });
}

const ONE_ID = ['show', 'publish', 'withdraw', 'get', 'lineage'];
const DISCOVERY = ['search', 'get', 'lineage'];

function command(words, args) {
  const [first, second, ...rest] = words;
  let cmd;
  if (first === 'init' && words.length === 1) cmd = { op: 'init' };
  else if (first === 'push' && words.length === 1) cmd = { op: 'push' };
  else if (first === 'catalog' && second === 'list' && rest.length === 0) cmd = { op: 'list' };
  else if (ONE_ID.includes(first)) {
    if (words.length !== 2) throw usage(`${first} takes one id: memtown ${first} <id>`);
    cmd = { op: first, id: second };
  } else if (first === 'search') {
    if (words.length < 2) throw usage('search needs something to look for: memtown search <words...>');
    cmd = { op: 'search', query: words.slice(1).join(' ') };
  } else throw usage(first ? `Unknown command: ${words.join(' ')}` : 'Give a command.');
  if (args.public && !DISCOVERY.includes(cmd.op)) throw usage('--public goes with search, get or lineage');
  if (args.publisher != null && cmd.op !== 'publish') throw usage('--publisher goes with publish');
  if (args.revision != null && cmd.op !== 'get') throw usage('--revision goes with get');
  if (args.to != null && cmd.op !== 'push') throw usage('--to goes with push');
  return cmd;
}

function run(catalog, ctx, cmd, args) {
  switch (cmd.op) {
    case 'init': return catalog.init(ctx);
    case 'list': return catalog.list(ctx);
    case 'show': return catalog.show(ctx, cmd.id);
    case 'publish': return catalog.publish(ctx, cmd.id, args.publisher != null ? { publisher: args.publisher } : {});
    case 'withdraw': return catalog.withdraw(ctx, cmd.id);
    case 'search': return catalog.search(ctx, cmd.query);
    case 'get': return catalog.get(ctx, cmd.id, args.revision != null ? { revision: args.revision } : {});
    case 'lineage': return catalog.lineage(ctx, cmd.id);
    case 'push': return push(catalog, ctx, args);
  }
}

// Export what the owner published and send it to the hosted catalog. The
// token travels only over HTTPS (plain HTTP only to this machine).
async function push(catalog, ctx, args) {
  const fail = (code, message) => Object.assign(new Error(message), { code, status: 400 });
  const to = args.to || process.env.MEMTOWN_REMOTE;
  if (!to) throw fail('NO_REMOTE', 'Give the hosted catalog with --to <url> or $MEMTOWN_REMOTE.');
  let url;
  try { url = new URL('/v1/push', to); } catch { throw fail('BAD_REMOTE', `${to} is not a URL.`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw fail('INSECURE_REMOTE', 'Push only over https (plain http only to localhost).');
  const token = process.env.MEMTOWN_PUSH_TOKEN;
  if (!token) throw fail('NO_TOKEN', 'Set $MEMTOWN_PUSH_TOKEN to the owner token.');

  const pkg = await catalog.export(ctx);
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(pkg) });
  } catch (err) {
    throw Object.assign(new Error(`Could not reach ${url.origin}: ${err.cause?.code || err.message}`), { code: 'UNREACHABLE', status: 502 });
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const e = body?.error || {};
    throw Object.assign(new Error(`${url.origin} refused the push: ${e.message || res.status}`), { code: e.code || 'PUSH_FAILED', status: res.status });
  }
  return { remote: url.origin, ...body };
}

const print = (json, value, text) => process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);

function render(op, data, home) {
  if (op === 'init') {
    const lines = [data.created ? `Created the MemTown catalog in ${home}.` : `The MemTown catalog in ${home} is already set up.`];
    if (data.sample) lines.push(`Added a sample entry: ${data.sample.id}  ${data.sample.title}`);
    return lines.join('\n');
  }
  if (op === 'list') {
    if (!data.entries.length) return 'The catalog has no entries.';
    return data.entries.map(e => `${e.id}  ${e.type.padEnd(8)}  ${e.title}`).join('\n');
  }
  if (op === 'publish') {
    const v = data.version;
    const how = data.created ? `Published revision ${v.revision}` : data.relisted ? `Listed again at revision ${v.revision}` : `Unchanged since revision ${v.revision}`;
    return [`${how} of ${v.title}.`, `  listing  ${data.listing.id}`, `  hash     ${v.content_hash}`].join('\n');
  }
  if (op === 'push') {
    if (!data.listings.length) return `Nothing published to push to ${data.remote}.`;
    return [`Pushed to ${data.remote}: ${data.created_versions} new version(s), ${data.unchanged_versions} unchanged.`,
      ...data.listings.map(l => `  ${l.id}  ${l.listed ? 'listed' : 'withdrawn'}`)].join('\n');
  }
  if (op === 'withdraw') {
    return `${data.withdrawn ? 'Withdrew' : 'Already withdrawn:'} ${data.listing.title} (${data.listing.id}).\n${data.note}`;
  }
  if (op === 'search') {
    if (!data.results.length) return `Nothing published matches "${data.query}".`;
    return data.results.map(r => `${r.id}  r${r.latest_revision}  ${r.title}`).join('\n');
  }
  if (op === 'get') {
    const v = data.version;
    return [
      v.title,
      `  listing    ${v.listing_id}`,
      `  revision   ${v.revision}`,
      `  type       ${v.entry_type}`,
      `  published  ${v.published_at} by ${v.publisher}`,
      `  hash       ${v.content_hash} (verified)`,
      ...(v.body ? ['', v.body] : []),
    ].join('\n');
  }
  if (op === 'lineage') {
    return [data.listing.title, ...data.versions.map(v => [
      `  r${v.revision}  ${v.published_at}  ${v.content_hash}${v.verified ? '' : '  DOES NOT VERIFY'}`,
      ...v.derived_from.map(d => `      derived from ${d.listing_id} r${d.revision}`),
    ].join('\n'))].join('\n');
  }
  const e = data.entry;
  return [
    e.title,
    `  id       ${e.id}`,
    `  type     ${e.type}`,
    `  status   ${e.status}`,
    `  created  ${e.created_at}`,
    `  hash     ${e.content_hash || '-'}`,
    ...(e.body ? ['', e.body] : []),
  ].join('\n');
}

async function main(argv) {
  let args;
  try {
    args = parse(argv);
    if (args.help) return print(false, null, USAGE), 0;
    if (args.version) return print(false, null, version), 0;
    args.cmd = command(args.words, args);
  } catch (err) {
    if (!err.usage) throw err;
    process.stderr.write(`memtown: ${err.message}\n\n${USAGE}\n`);
    return 2;
  }

  // ARK's startup messages go to stderr only with MEMTOWN_DEBUG set.
  const log = process.env.MEMTOWN_DEBUG ? (...a) => console.error(...a) : () => {};
  try {
    const catalog = await open({ home: args.home, log });
    const ctx = args.public ? visitor() : localOwner();
    const data = await run(catalog, ctx, args.cmd, args);
    print(args.json, data, render(args.cmd.op, data, catalog.home));
    return 0;
  } catch (err) {
    if (args.json) print(true, { error: { code: err.code || 'ERROR', status: err.status || 500, message: err.message } });
    else process.stderr.write(`memtown: ${err.message}\n`);
    return 1;
  }
}

main(process.argv.slice(2)).then(
  code => { process.exitCode = code; },
  err => { process.stderr.write(`memtown: ${err.stack || err}\n`); process.exitCode = 1; },
);
