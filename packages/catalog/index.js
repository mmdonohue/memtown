'use strict';

// @memtown/catalog: MemTown's domain layer over ARK.
//
// Every operation is a MemTown action, declared to ARK at bootstrap and run
// through ARK's governed dispatch: its capability is checked against the
// caller's rank, and each call leaves a ledger entry. The CLI, the MCP server
// and the HTTP API only resolve who is calling and format results;
// none of them holds catalog logic or touches storage.
//
// Storage is ARK's. The catalog is an Ark (ARK's container artifact) marked
// as MemTown's, and its entries are the artifacts it contains. Nothing here
// keeps a second store or a second ledger.

const fs = require('node:fs');
const publishing = require('./publish');
const pushing = require('./push');
const collecting = require('./collections');
const os = require('node:os');
const path = require('node:path');

const CATALOG_KIND = 'memtown.catalog';

// Capabilities MemTown declares to ARK. Ranks follow ARK's scale (100 is an
// owner). The local catalog is its owner's: to set up, to read, and to
// publish from. Discovery (search, get, lineage) is open to anyone, guests
// included, and ARK's visibility rules limit it to what has been published.
const CAPABILITIES = {
  'memtown.read': { min_rank: 100 },
  'memtown.write': { min_rank: 100 },
  'memtown.publish': { min_rank: 100 },
  'memtown.discover': { min_rank: 0, guest: true },
};

// The entry `memtown init` seeds so a new catalog has something to list.
// Synthetic: no personal or private data.
const SAMPLE_ENTRY = {
  artifact_type: 'note',
  title: 'Welcome to MemTown',
  body: [
    'This is a sample entry in your local MemTown catalog.',
    '',
    'MemTown lists ARK artifacts. This catalog is local and private:',
    'nothing in it is shared until you publish it with `memtown publish <id>`.',
  ].join('\n'),
  metadata: { memtown: { sample: true } },
};

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

// Run an ARK action as the same caller, inside a MemTown action.
const call = (dispatch, ctx, action, payload) => dispatch({ action, payload }, ctx).then(r => r.data);

async function findCatalog(dispatch, ctx) {
  const { arks = [] } = await call(dispatch, ctx, 'ark.list', {});
  const mine = arks.filter(a => a.metadata?.memtown?.kind === CATALOG_KIND);
  // init creates one and only one; the oldest wins if another appeared.
  mine.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  return mine[0] || null;
}

async function requireCatalog(dispatch, ctx) {
  const catalog = await findCatalog(dispatch, ctx);
  if (!catalog) throw fail(409, 'NOT_INITIALIZED', 'There is no MemTown catalog here yet. Run `memtown init` first.');
  return catalog;
}

async function members(dispatch, ctx, catalog) {
  const { artifacts = [] } = await call(dispatch, ctx, 'ark.get', { ark_id: catalog.id });
  return artifacts;
}

const entrySummary = a => ({
  id: a.id,
  type: a.artifact_type,
  title: a.title,
  status: a.status,
  created_at: a.created_at,
  content_hash: a.content_hash || null,
});

const catalogSummary = c => ({ id: c.id, title: c.title, created_at: c.created_at });

// One of the catalog's entries, in full. Any other id is "not found".
async function requireEntry(dispatch, ctx, id) {
  const catalog = await requireCatalog(dispatch, ctx);
  if (!(await members(dispatch, ctx, catalog)).some(a => a.id === id)) {
    throw fail(404, 'NOT_FOUND', `No catalog entry with id ${id}.`);
  }
  const { artifact } = await call(dispatch, ctx, 'artifact.get', { artifact_id: id });
  return { catalog, entry: artifact };
}

// The actions, as ARK's bootstrap takes them. dispatch is ARK's, bound in
// open() once the runtime exists.
function actions(dispatch, { mediaHosts = null } = {}) {
  return {
    // Set up the catalog once; later runs change nothing. The sample entry is
    // added only to a catalog with no entries.
    'memtown.init': {
      capability: 'memtown.write',
      async handler(ctx) {
        let catalog = await findCatalog(dispatch, ctx);
        const created = !catalog;
        if (created) {
          ({ ark: catalog } = await call(dispatch, ctx, 'ark.create', {
            title: 'MemTown catalog',
            summary: 'Local MemTown catalog',
            visibility: 'private',
            metadata: { memtown: { kind: CATALOG_KIND, version: 1 } },
          }));
        }
        let sample = null;
        if ((await members(dispatch, ctx, catalog)).length === 0) {
          ({ artifact: sample } = await call(dispatch, ctx, 'artifact.create', { ...SAMPLE_ENTRY, ark_id: catalog.id }));
        }
        return { data: { catalog: catalogSummary(catalog), created, sample: sample ? entrySummary(sample) : null } };
      },
    },

    'memtown.list': {
      capability: 'memtown.read',
      async handler(ctx) {
        const catalog = await requireCatalog(dispatch, ctx);
        const entries = (await members(dispatch, ctx, catalog)).map(entrySummary);
        return { data: { catalog: catalogSummary(catalog), entries } };
      },
    },

    // One entry, by id. Only the catalog's own entries: an id of any other
    // artifact in the same ARK store is "not found", not shown.
    'memtown.show': {
      capability: 'memtown.read',
      async handler(ctx, payload = {}) {
        const id = typeof payload.id === 'string' ? payload.id.trim() : '';
        if (!id) throw fail(400, 'ID_REQUIRED', 'Give the id of a catalog entry.');
        const { entry: artifact } = await requireEntry(dispatch, ctx, id);
        return { data: { entry: { ...entrySummary(artifact), body: artifact.body ?? null, metadata: artifact.metadata || {} } } };
      },
    },

    ...publishing.actions(dispatch, { requireEntry: (ctx, id) => requireEntry(dispatch, ctx, id) }),
    ...pushing.actions(dispatch, { requireCatalog: ctx => requireCatalog(dispatch, ctx), mediaHosts }),
    ...collecting.actions(dispatch, { requireCatalog: ctx => requireCatalog(dispatch, ctx), members: (ctx, catalog) => members(dispatch, ctx, catalog) }),
  };
}

// Where the local catalog lives: MEMTOWN_HOME, else ~/.memtown.
function defaultHome() {
  return process.env.MEMTOWN_HOME || path.join(os.homedir(), '.memtown');
}

// Start ARK on a catalog and register MemTown's actions: the local SQLite
// catalog in `home`, or, given a Supabase `client` (hosted), ARK's Postgres
// adapter over it. ARK runs one runtime per process, so a process opens one
// catalog. `log` receives ARK's startup messages, which are diagnostics, not
// a command's output. `mediaHosts`: the hosts a pushed media reference may
// point at (hosted); null takes any https host (a local catalog).
let opened = null;
async function open({ home = defaultHome(), client = null, mediaHosts = null, log = (...args) => console.error(...args) } = {}) {
  home = client ? 'hosted' : path.resolve(home);
  if (opened) {
    if (opened.home !== home) throw new Error(`This process already opened the catalog at ${opened.home}`);
    return opened;
  }
  if (!client) fs.mkdirSync(home, { recursive: true });
  const saved = { log: console.log, warn: console.warn, info: console.info };
  console.log = console.warn = console.info = log;
  let ark;
  try {
    ark = require('ark');
    await ark.bootstrap({
      db: client ? { client } : { driver: 'sqlite', path: path.join(home, 'catalog.sqlite') },
      capabilities: CAPABILITIES,
      actions: actions(ark.dispatch, { mediaHosts }),
    });
  } finally {
    Object.assign(console, saved);
  }
  const run = (action, payload, ctx) => ark.dispatch({ action, payload: payload || {} }, ctx).then(r => r.data);
  opened = {
    home,
    init: ctx => run('memtown.init', {}, ctx),
    list: ctx => run('memtown.list', {}, ctx),
    show: (ctx, id) => run('memtown.show', { id }, ctx),
    publish: (ctx, id, options = {}) => run('memtown.publish', { id, ...options }, ctx),
    withdraw: (ctx, id) => run('memtown.withdraw', { id }, ctx),
    search: (ctx, query) => run('memtown.search', { query }, ctx),
    get: (ctx, id, options = {}) => run('memtown.get', { id, ...options }, ctx),
    lineage: (ctx, id) => run('memtown.lineage', { id }, ctx),
    browse: (ctx, options = {}) => run('memtown.browse', options, ctx),
    export: ctx => run('memtown.export', {}, ctx),
    ingest: (ctx, pkg) => run('memtown.ingest', pkg, ctx),
    clone: (ctx, bundle, options = {}) => run('memtown.clone', { bundle, include_private: options.includePrivate === true }, ctx),
    publishBatch: (ctx, options = {}) => run('memtown.publish_batch', options, ctx),
    collections: (ctx, options = {}) => run('memtown.collections', options, ctx),
    collection: (ctx, id, options = {}) => run('memtown.collection', { id, ...options }, ctx),
    collectionBundle: (ctx, id, options = {}) => run('memtown.collection_bundle', { id, ...options }, ctx),
    // The action's ledger entry, for audits and tests.
    dispatch: (input, ctx) => ark.dispatch(input, ctx),
  };
  return opened;
}

module.exports = { open, defaultHome, CAPABILITIES, CATALOG_KIND, SAMPLE_ENTRY, hashOf: publishing.hashOf };
