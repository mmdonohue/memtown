'use strict';

// The hosted catalog and handler, configured from the environment.
//
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   the database (hosted)
//   MEMTOWN_DB_SCHEMA                         its schema (default: ark)
//   MEMTOWN_HOME                              a local SQLite catalog instead (development and tests only)
//   MEMTOWN_OWNER_TOKEN_SHA256                sha256 (hex) of the owner's push token; unset: pushes are refused
//   MEMTOWN_MEDIA_HOSTS                       hosts a pushed image may be on, comma-separated; unset: none
//                                             (keep in step with img-src in vercel.json)
//   MEMTOWN_READS_PER_MINUTE, MEMTOWN_PUSHES_PER_MINUTE   per-address limits (defaults 120, 10)

const { open } = require('@memtown/catalog');
const { createHandler } = require('./handler');

function mediaHostsFrom(env) {
  return new Set(String(env.MEMTOWN_MEDIA_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean));
}

function openCatalog(env = process.env) {
  const log = env.MEMTOWN_DEBUG ? (...a) => console.error(...a) : () => {};
  const mediaHosts = mediaHostsFrom(env);
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    const { createClient } = require('@supabase/supabase-js');
    const client = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      db: { schema: env.MEMTOWN_DB_SCHEMA || 'ark' },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    return open({ client, mediaHosts, log });
  }
  if (env.VERCEL) throw new Error('MemTown API: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when deployed.');
  if (!env.MEMTOWN_HOME) throw new Error('MemTown API: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or MEMTOWN_HOME for a local catalog.');
  return open({ home: env.MEMTOWN_HOME, mediaHosts, log });
}

function handlerFromEnv(env = process.env) {
  const catalog = openCatalog(env);
  catalog.catch(() => {}); // reported by each request that awaits it
  const num = (v, d) => (v == null || v === '' ? d : Number(v));
  return createHandler({
    catalog,
    ownerTokenSha256: env.MEMTOWN_OWNER_TOKEN_SHA256 || null,
    readsPerMinute: num(env.MEMTOWN_READS_PER_MINUTE, 120),
    pushesPerMinute: num(env.MEMTOWN_PUSHES_PER_MINUTE, 10),
  });
}

module.exports = { handlerFromEnv, openCatalog, mediaHostsFrom };
