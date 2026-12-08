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
  init               set up the local catalog (safe to run again)
  catalog list       list the catalog's entries
  show <id>          show one entry

Options:
  --json             print machine-readable JSON
  --home <dir>       the catalog's folder (default: $MEMTOWN_HOME, else ~/.memtown)
  -h, --help         show this help
  -v, --version      show the version`;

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

function parse(argv) {
  const args = { json: false, home: undefined, words: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--home') {
      if (!argv[i + 1]) throw usage('--home needs a folder');
      args.home = argv[++i];
    } else if (a.startsWith('--home=')) args.home = a.slice('--home='.length);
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

function command(words) {
  const [first, second, ...rest] = words;
  if (first === 'init' && words.length === 1) return { op: 'init' };
  if (first === 'catalog' && second === 'list' && rest.length === 0) return { op: 'list' };
  if (first === 'show' && words.length === 2) return { op: 'show', id: second };
  if (first === 'show') throw usage('show takes one id: memtown show <id>');
  throw usage(first ? `Unknown command: ${words.join(' ')}` : 'Give a command.');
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
    args.cmd = command(args.words);
  } catch (err) {
    if (!err.usage) throw err;
    process.stderr.write(`memtown: ${err.message}\n\n${USAGE}\n`);
    return 2;
  }

  // ARK's startup messages go to stderr only with MEMTOWN_DEBUG set.
  const log = process.env.MEMTOWN_DEBUG ? (...a) => console.error(...a) : () => {};
  try {
    const catalog = await open({ home: args.home, log });
    const ctx = localOwner();
    const { op, id } = args.cmd;
    const data = op === 'init' ? await catalog.init(ctx) : op === 'list' ? await catalog.list(ctx) : await catalog.show(ctx, id);
    print(args.json, data, render(op, data, catalog.home));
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
