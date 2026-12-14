import type pg from 'pg';

/** Ordered, append-only list of migrations. Never edit an applied one; add a new one. */
export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
CREATE TABLE runs (
  id                  text PRIMARY KEY,
  parent_run_id       text REFERENCES runs(id),
  root_run_id         text NOT NULL,
  workflow            text NOT NULL,
  workflow_version    integer NOT NULL,
  input               jsonb NOT NULL,
  status              text NOT NULL CHECK (status IN ('queued','running','suspended','completed','failed','cancelled')),
  lease_owner         text,
  lease_epoch         bigint NOT NULL DEFAULT 0,
  lease_expires_at    timestamptz,
  wake_at             timestamptz,
  wake_requested      boolean NOT NULL DEFAULT false,
  cancel_requested    boolean NOT NULL DEFAULT false,
  next_seq            integer NOT NULL DEFAULT 0,
  forked_from_run_id  text,
  forked_from_step_id text,
  overrides           jsonb,
  result              jsonb,
  error               jsonb,
  cost_usd            double precision NOT NULL DEFAULT 0,
  input_tokens        bigint NOT NULL DEFAULT 0,
  output_tokens       bigint NOT NULL DEFAULT 0,
  llm_calls           integer NOT NULL DEFAULT 0,
  claims              integer NOT NULL DEFAULT 0,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  completed_at        timestamptz
);
-- Claim query support: one partial index per claimable state.
CREATE INDEX runs_queued_idx    ON runs (created_at)       WHERE status = 'queued';
CREATE INDEX runs_running_idx   ON runs (lease_expires_at) WHERE status = 'running';
CREATE INDEX runs_suspended_idx ON runs (wake_at)          WHERE status = 'suspended';
CREATE INDEX runs_parent_idx    ON runs (parent_run_id);
CREATE INDEX runs_root_idx      ON runs (root_run_id);
CREATE INDEX runs_created_idx   ON runs (created_at DESC);

-- The append-only log. (run_id, seq) uniqueness means two writers can never both write seq N.
CREATE TABLE events (
  run_id      text NOT NULL REFERENCES runs(id),
  seq         integer NOT NULL,
  type        text NOT NULL,
  step_id     text,
  step_name   text,
  step_kind   text,
  payload     jsonb NOT NULL,
  lease_epoch bigint NOT NULL,
  source      text NOT NULL DEFAULT 'trusted' CHECK (source IN ('trusted','untrusted')),
  taint       text[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE signals (
  run_id      text NOT NULL REFERENCES runs(id),
  key         text NOT NULL,
  step_id     text NOT NULL,
  kind        text NOT NULL,
  status      text NOT NULL CHECK (status IN ('pending','resolved')),
  request     jsonb NOT NULL,
  decision    text,
  result      jsonb,
  resolved_by text,
  note        text,
  timeout_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  PRIMARY KEY (run_id, key)
);
CREATE INDEX signals_pending_idx ON signals (created_at) WHERE status = 'pending';

CREATE TABLE workers (
  id             text PRIMARY KEY,
  pid            integer,
  host           text,
  started_at     timestamptz NOT NULL DEFAULT now(),
  last_heartbeat timestamptz NOT NULL DEFAULT now(),
  active_runs    integer NOT NULL DEFAULT 0
);
`,
  },
];

const LOCK_ID = 727_272;

export async function migrate(pool: pg.Pool): Promise<number[]> {
  const client = await pool.connect();
  const applied: number[] = [];
  try {
    // Several workers may start at once; only one migrates.
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set(
      (await client.query<{ version: number }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version),
    );
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]);
        await client.query('COMMIT');
        applied.push(m.version);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    client.release();
  }
  return applied;
}
