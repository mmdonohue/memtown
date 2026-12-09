#!/usr/bin/env node
'use strict';

// memtown-mcp: a local MCP server (stdio) for the MemTown catalog.
//
// A thin gateway, like the CLI. Each tool calls the same @memtown/catalog
// action the CLI does, through ARK's governed dispatch. No catalog logic or
// storage access lives here.
//
// Whoever connects is an anonymous visitor: the tools find, retrieve and
// trace what the owner has published, and nothing else. There is no tool to
// publish, withdraw or read the private catalog, and connecting gives a
// client no authority. Those stay with the owner's own `memtown` command.
//
// Protocol: JSON-RPC 2.0, one message per line on stdin/stdout. stdout
// carries only protocol messages; anything else (ARK's diagnostics) goes to
// stderr.

const { open } = require('@memtown/catalog');
const { version } = require('../package.json');

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const out = process.stdout.write.bind(process.stdout);
for (const k of ['log', 'info', 'warn', 'debug']) console[k] = (...a) => console.error(...a);

// The caller every tool runs as. Its label comes from the client's own
// clientInfo, for the ledger only: it never changes rank or role.
let clientLabel = 'unknown';
const visitor = () => ({ ark_actor_id: `mcp:${clientLabel}`, store_id: 1, role: 'GUEST', rank: 0, source: 'memtown-mcp' });

// ── Tool schemas ─────────────────────────────────────────────────────────────

const ID = { type: 'string', minLength: 1, maxLength: 100, description: 'A published listing id (from memtown_search).' };
const LISTING = {
  type: 'object',
  properties: {
    id: { type: 'string' }, title: { type: ['string', 'null'] }, summary: { type: ['string', 'null'] },
    entry_type: { type: 'string' }, latest_revision: { type: 'integer' }, listed: { type: 'boolean' },
  },
  required: ['id', 'title', 'entry_type', 'latest_revision', 'listed'],
};
const PIN = {
  type: 'object',
  properties: { listing_id: { type: 'string' }, revision: { type: 'integer' }, content_hash: { type: 'string' } },
  required: ['listing_id', 'revision', 'content_hash'],
};
const VERSION_FIELDS = {
  listing_id: { type: 'string' }, version_id: { type: 'string' }, revision: { type: 'integer' },
  entry_type: { type: 'string' }, title: { type: ['string', 'null'] }, summary: { type: ['string', 'null'] },
  content_hash: { type: 'string', description: 'sha256 of [entry_type, title, summary, body]' },
  verified: { type: 'boolean' }, published_at: { type: 'string' }, publisher: { type: 'string' },
  evidence: { type: 'object', properties: { ark_ledger_id: { type: ['string', 'null'] } } },
  supersedes: { type: ['string', 'null'] }, derived_from: { type: 'array', items: PIN },
};
const VERSION_REQUIRED = ['listing_id', 'version_id', 'revision', 'entry_type', 'content_hash', 'verified', 'published_at', 'publisher', 'derived_from'];

const TOOLS = [
  {
    name: 'memtown_search',
    title: 'Search MemTown',
    description: 'Search what the local MemTown catalog has published. Every word must appear in the title, summary or body of a listing\'s latest version.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1, maxLength: 200 } },
      required: ['query'], additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, results: { type: 'array', items: LISTING } },
      required: ['query', 'results'],
    },
    run: (catalog, ctx, args) => catalog.search(ctx, args.query),
  },
  {
    name: 'memtown_get',
    title: 'Get a published MemTown entry',
    description: 'One published version of a listing (the latest, or a given revision) with its content, provenance and hash. It is verified against its hash, and refused if it no longer matches.',
    inputSchema: {
      type: 'object',
      properties: { id: ID, revision: { type: 'integer', minimum: 1 } },
      required: ['id'], additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        listing: LISTING,
        version: { type: 'object', properties: { ...VERSION_FIELDS, body: { type: ['string', 'null'] } }, required: [...VERSION_REQUIRED, 'body'] },
      },
      required: ['listing', 'version'],
    },
    run: (catalog, ctx, args) => catalog.get(ctx, args.id, args.revision != null ? { revision: args.revision } : {}),
  },
  {
    name: 'memtown_lineage',
    title: 'Trace a published MemTown entry',
    description: 'Every published version of a listing, newest first: what each superseded, which published entries it was derived from, and whether it still verifies.',
    inputSchema: {
      type: 'object',
      properties: { id: ID },
      required: ['id'], additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        listing: LISTING,
        versions: { type: 'array', items: { type: 'object', properties: VERSION_FIELDS, required: VERSION_REQUIRED } },
      },
      required: ['listing', 'versions'],
    },
    run: (catalog, ctx, args) => catalog.lineage(ctx, args.id),
  },
];

// Arguments checked against the tool's own input schema before any call:
// only the declared properties, of the declared types and sizes.
function checkArgs(tool, args) {
  const schema = tool.inputSchema;
  if (args == null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  for (const key of Object.keys(args)) if (!schema.properties[key]) return `unknown argument: ${key}`;
  for (const key of schema.required) if (args[key] == null) return `missing argument: ${key}`;
  for (const [key, value] of Object.entries(args)) {
    const p = schema.properties[key];
    if (p.type === 'string') {
      if (typeof value !== 'string') return `${key} must be a string`;
      if (value.length < (p.minLength ?? 0) || value.length > (p.maxLength ?? Infinity)) return `${key} must be ${p.minLength} to ${p.maxLength} characters`;
    }
    if (p.type === 'integer' && (!Number.isInteger(value) || value < (p.minimum ?? -Infinity))) return `${key} must be a whole number from ${p.minimum}`;
  }
  return null;
}

// ── JSON-RPC ─────────────────────────────────────────────────────────────────

const send = msg => out(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const reply = (id, result) => send({ id, result });
const replyError = (id, code, message) => send({ id, error: { code, message } });

function toolResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}
function toolError(code, status, message) {
  const error = { code, status, message };
  return { content: [{ type: 'text', text: JSON.stringify({ error }) }], structuredContent: { error }, isError: true };
}

let catalogPromise = null;
function catalog(home) {
  if (!catalogPromise) catalogPromise = open({ home, log: (...a) => console.error(...a) });
  return catalogPromise;
}

async function handle(msg, home) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return replyError(msg?.id ?? null, -32600, 'Invalid request');
  }
  const { id, method, params = {} } = msg;
  const isNotification = id === undefined;
  if (isNotification) return; // notifications/initialized, cancelled: nothing to answer

  switch (method) {
    case 'initialize': {
      const label = String(params?.clientInfo?.name || 'unknown').replace(/[^\w.-]/g, '').slice(0, 40);
      clientLabel = label || 'unknown';
      const requested = params?.protocolVersion;
      return reply(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'memtown', version },
        instructions: 'Find, retrieve and trace what the local MemTown catalog has published. Read-only: publishing stays with the catalog owner\'s own memtown command.',
      });
    }
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS.map(({ run, ...t }) => t) });
    case 'tools/call': {
      const tool = TOOLS.find(t => t.name === params?.name);
      if (!tool) return replyError(id, -32602, `Unknown tool: ${params?.name}`);
      const problem = checkArgs(tool, params.arguments);
      if (problem) return reply(id, toolError('INVALID_ARGUMENTS', 400, problem));
      try {
        const data = await tool.run(await catalog(home), visitor(), params.arguments || {});
        return reply(id, toolResult(data));
      } catch (err) {
        if (!err.status) console.error(err);
        return reply(id, toolError(err.code || 'ERROR', err.status || 500, err.status ? err.message : 'The catalog could not answer.'));
      }
    }
    default:
      return replyError(id, -32601, `Method not found: ${method}`);
  }
}

function main(argv) {
  let home;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--home' && argv[i + 1]) home = argv[++i];
    else if (argv[i].startsWith('--home=')) home = argv[i].slice('--home='.length);
    else if (argv[i] === '-v' || argv[i] === '--version') return out(`${version}\n`);
    else {
      process.stderr.write(`Usage: memtown-mcp [--home <dir>]\n\nA stdio MCP server for the MemTown catalog. Your MCP client starts it.\n`);
      process.exitCode = argv[i] === '-h' || argv[i] === '--help' ? 0 : 2;
      return;
    }
  }

  let buffer = '';
  let queue = Promise.resolve();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      // One at a time, in order: ARK runs one catalog per process.
      queue = queue.then(() => handle(msg, home)).catch(err => console.error(err));
    }
  });
  process.stdin.on('end', () => { queue.then(() => process.exit(0)); });
}

main(process.argv.slice(2));
