-- Hosted MemTown: ARK's tables in their own Postgres schema, `ark`.
--
-- Runs in an existing Supabase project (ZuZu's) without touching its other
-- tables: everything here lives in the `ark` schema, and MemTown's server
-- points its Supabase client at it (db: { schema: 'ark' }). ARK's code keeps
-- its plain table names. The tables mirror ARK's portable schema
-- (adapters/sqlite.schema.sql in ARK) with Postgres types.
--
-- Access: row level security is on with no policies, and the anon and
-- authenticated roles get no grants, so Supabase's public keys reach nothing
-- here. Only the server's service role reads and writes.
--
-- After running this, add `ark` to "Exposed schemas" in the project's API
-- settings so the service role can reach it over the REST API.
--
-- Safe to run again.

CREATE SCHEMA IF NOT EXISTS ark;

CREATE TABLE IF NOT EXISTS ark.artifacts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id        text,
  store_id       integer,
  artifact_type  text,
  title          text,
  slug           text,
  summary        text,
  body           text,
  status         text DEFAULT 'draft',
  metadata       jsonb DEFAULT '{}'::jsonb,
  context        jsonb DEFAULT '{}'::jsonb,
  tag_keys       text[] DEFAULT '{}',
  owner_id       integer,
  created_by     integer,
  updated_by     integer,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  inactive       boolean DEFAULT false,
  domain_id      uuid,
  template_id    uuid,
  content_hash   text
);

CREATE TABLE IF NOT EXISTS ark.artifact_media (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artifact_id       uuid,
  media_type        text,
  provider          text,
  url               text,
  thumbnail_url     text,
  title             text,
  caption           text,
  alt               text,
  mime_type         text,
  file_size         bigint,
  width             integer,
  height            integer,
  duration_seconds  integer,
  sort_order        integer DEFAULT 0,
  metadata          jsonb DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  status            text DEFAULT 'active',
  updated_at        timestamptz NOT NULL DEFAULT now(),
  data_url          text,
  content_hash      text
);

CREATE TABLE IF NOT EXISTS ark.artifact_relations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_artifact_id   uuid REFERENCES ark.artifacts(id),
  target_artifact_id   uuid REFERENCES ark.artifacts(id),
  relation_type        text,
  order_index          integer,
  metadata             jsonb DEFAULT '{}'::jsonb,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ark.artifact_events (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id             integer NOT NULL,
  artifact_id          uuid NOT NULL,
  actor_id             integer,
  event_type           text,
  event_name           text,
  payload              jsonb DEFAULT '{}'::jsonb,
  related_artifact_id  uuid,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ark.artifact_chains (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      integer,
  principal_id  bigint,
  action        text,
  status        text DEFAULT 'pending',
  context       jsonb DEFAULT '{}'::jsonb,
  error         jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  completed_at  timestamptz
);

CREATE TABLE IF NOT EXISTS ark.artifact_chain_steps (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chain_id      uuid,
  step_index    integer,
  action        text,
  status        text DEFAULT 'pending',
  input         jsonb DEFAULT '{}'::jsonb,
  result        jsonb,
  error         jsonb,
  started_at    timestamptz,
  completed_at  timestamptz
);

CREATE TABLE IF NOT EXISTS ark.artifact_ledger (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id            integer,
  actor_id            integer,
  action              text,
  contract_id         uuid,
  canonical_payload   jsonb DEFAULT '{}'::jsonb,
  resolved_contract   jsonb DEFAULT '{}'::jsonb,
  execution_trace     jsonb DEFAULT '[]'::jsonb,
  chain_id            uuid,
  resolution          text,
  error               jsonb,
  provenance          jsonb DEFAULT '{}'::jsonb,
  status              text DEFAULT 'open',
  opened_at           timestamptz NOT NULL DEFAULT now(),
  closed_at           timestamptz,
  duration_ms         integer,
  usage               jsonb
);

CREATE TABLE IF NOT EXISTS ark.ark_actors (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      integer,
  role_id       uuid,
  display_name  text,
  email         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  inactive      boolean DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_artifacts_store          ON ark.artifacts(store_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_type           ON ark.artifacts(artifact_type);
CREATE INDEX IF NOT EXISTS idx_artifacts_visibility     ON ark.artifacts((context->>'visibility'));
CREATE INDEX IF NOT EXISTS idx_artifact_media_artifact  ON ark.artifact_media(artifact_id);
CREATE INDEX IF NOT EXISTS idx_artifact_media_hash      ON ark.artifact_media(content_hash);
CREATE INDEX IF NOT EXISTS idx_artifact_relations_src   ON ark.artifact_relations(source_artifact_id);
CREATE INDEX IF NOT EXISTS idx_artifact_relations_tgt   ON ark.artifact_relations(target_artifact_id);
CREATE INDEX IF NOT EXISTS idx_artifact_events_artifact ON ark.artifact_events(artifact_id);
CREATE INDEX IF NOT EXISTS idx_artifact_chain_steps     ON ark.artifact_chain_steps(chain_id);
CREATE INDEX IF NOT EXISTS idx_artifact_ledger_store    ON ark.artifact_ledger(store_id);
CREATE INDEX IF NOT EXISTS idx_ark_actors_store         ON ark.ark_actors(store_id);

-- ARK's SchemaReflector reads column lists through this RPC. Scoped to the
-- `ark` schema only.
CREATE OR REPLACE FUNCTION ark.ark_get_table_columns(p_table text)
RETURNS TABLE (column_name text, data_type text, is_nullable boolean, column_default text, ordinal_position integer)
LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = ''
AS $$
  SELECT c.column_name::text, c.data_type::text, (c.is_nullable = 'YES')::boolean,
         c.column_default::text, c.ordinal_position::integer
  FROM information_schema.columns c
  WHERE c.table_schema = 'ark' AND c.table_name = p_table
  ORDER BY c.ordinal_position;
$$;

-- Lock it down: RLS on everywhere, no policies; only service_role (which
-- bypasses RLS) gets grants.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'ark' LOOP
    EXECUTE format('ALTER TABLE ark.%I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

REVOKE ALL ON SCHEMA ark FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA ark FROM PUBLIC;
REVOKE ALL ON FUNCTION ark.ark_get_table_columns(text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON SCHEMA ark FROM anon, authenticated';
    EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA ark FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA ark TO service_role';
    EXECUTE 'GRANT ALL ON ALL TABLES IN SCHEMA ark TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ark.ark_get_table_columns(text) TO service_role';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA ark GRANT ALL ON TABLES TO service_role';
  END IF;
END $$;
