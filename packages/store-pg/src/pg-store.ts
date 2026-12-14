// Postgres implementation of the Store contract.
//  - events + runs projection written in one transaction, fenced by lease_epoch under FOR UPDATE
//  - claiming uses FOR UPDATE SKIP LOCKED, so concurrent workers never block on or double-claim a row
//  - all time comparisons use the database clock (now()), never worker clocks
//  - NOTIFY is a wake-up hint only; workers also poll
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import {
  LeaseLostError,
  isTerminalEvent,
  newRunRecord,
  project,
  toJson,
  type AppendEffects,
  type Claim,
  type ListRunsQuery,
  type NewEvent,
  type NewRun,
  type RunRecord,
  type RunStatus,
  type Signal,
  type SignalResolution,
  type Store,
  type StoreNotification,
  type StoredEvent,
  type WorkerInfo,
} from '@ratchet/core';
import { migrate } from './migrations.ts';

// bigint columns (epoch, tokens) fit comfortably in a JS number.
pg.types.setTypeParser(20, (v) => Number(v));

const CHANNEL = 'ratchet';

// Kysely table types (selects only; writes use sql templates for precise control).
interface RunsTable {
  id: string;
  parent_run_id: string | null;
  root_run_id: string;
  workflow: string;
  workflow_version: number;
  input: unknown;
  status: RunStatus;
  lease_owner: string | null;
  lease_epoch: number;
  lease_expires_at: Date | null;
  wake_at: Date | null;
  wake_requested: boolean;
  cancel_requested: boolean;
  next_seq: number;
  forked_from_run_id: string | null;
  forked_from_step_id: string | null;
  overrides: unknown;
  result: unknown;
  error: unknown;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  llm_calls: number;
  claims: number;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}
interface EventsTable {
  run_id: string;
  seq: number;
  type: string;
  step_id: string | null;
  step_name: string | null;
  step_kind: string | null;
  payload: unknown;
  lease_epoch: number;
  source: 'trusted' | 'untrusted';
  taint: string[];
  created_at: Date;
}
interface SignalsTable {
  run_id: string;
  key: string;
  step_id: string;
  kind: string;
  status: 'pending' | 'resolved';
  request: unknown;
  decision: string | null;
  result: unknown;
  resolved_by: string | null;
  note: string | null;
  timeout_at: Date | null;
  created_at: Date;
  resolved_at: Date | null;
}
interface WorkersTable {
  id: string;
  pid: number | null;
  host: string | null;
  started_at: Date;
  last_heartbeat: Date;
  active_runs: number;
}
interface DB {
  runs: RunsTable;
  events: EventsTable;
  signals: SignalsTable;
  workers: WorkersTable;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const j = (v: unknown): string => JSON.stringify(v === undefined ? null : v);

function toRun(r: RunsTable): RunRecord {
  return {
    id: r.id,
    parentRunId: r.parent_run_id,
    rootRunId: r.root_run_id,
    workflow: r.workflow,
    workflowVersion: r.workflow_version,
    input: r.input,
    status: r.status,
    leaseOwner: r.lease_owner,
    leaseEpoch: Number(r.lease_epoch),
    leaseExpiresAt: iso(r.lease_expires_at),
    wakeAt: iso(r.wake_at),
    wakeRequested: r.wake_requested,
    cancelRequested: r.cancel_requested,
    nextSeq: r.next_seq,
    forkedFromRunId: r.forked_from_run_id,
    forkedFromStepId: r.forked_from_step_id,
    overrides: (r.overrides as RunRecord['overrides']) ?? null,
    result: r.result,
    error: (r.error as RunRecord['error']) ?? null,
    costUsd: Number(r.cost_usd),
    inputTokens: Number(r.input_tokens),
    outputTokens: Number(r.output_tokens),
    llmCalls: r.llm_calls,
    claims: r.claims,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    completedAt: iso(r.completed_at),
  };
}

function toEvent(r: EventsTable): StoredEvent {
  return {
    runId: r.run_id,
    seq: r.seq,
    type: r.type,
    stepId: r.step_id,
    stepName: r.step_name,
    stepKind: r.step_kind,
    payload: r.payload,
    leaseEpoch: Number(r.lease_epoch),
    source: r.source,
    taint: r.taint ?? [],
    createdAt: r.created_at.toISOString(),
  } as StoredEvent;
}

function toSignal(r: SignalsTable): Signal {
  return {
    runId: r.run_id,
    key: r.key,
    stepId: r.step_id,
    kind: r.kind as Signal['kind'],
    status: r.status,
    request: r.request,
    decision: r.decision as Signal['decision'],
    result: r.result,
    resolvedBy: r.resolved_by,
    note: r.note,
    timeoutAt: iso(r.timeout_at),
    createdAt: r.created_at.toISOString(),
    resolvedAt: iso(r.resolved_at),
  };
}

export interface PgStoreOptions {
  connectionString: string;
  /** Pool size. Default 10. */
  max?: number;
  /** Run migrations on connect. Default true. */
  migrate?: boolean;
}

export class PgStore implements Store {
  readonly pool: pg.Pool;
  readonly db: Kysely<DB>;
  private listenClient: pg.Client | null = null;
  private listenReady: Promise<void> | null = null;
  private readonly listeners = new Set<(n: StoreNotification) => void>();
  private closed = false;

  private constructor(private readonly opts: PgStoreOptions) {
    this.pool = new pg.Pool({ connectionString: opts.connectionString, max: opts.max ?? 10 });
    // Idle-client errors (e.g. the server restarting) must not crash the process.
    this.pool.on('error', () => {});
    this.db = new Kysely<DB>({ dialect: new PostgresDialect({ pool: this.pool }) });
  }

  static async connect(opts: PgStoreOptions): Promise<PgStore> {
    const s = new PgStore(opts);
    if (opts.migrate !== false) await migrate(s.pool);
    return s;
  }

  async now(): Promise<Date> {
    const r = await sql<{ now: Date }>`SELECT now() AS now`.execute(this.db);
    return r.rows[0]!.now;
  }

  // ---- runs ----

  private async insertRun(trx: Transaction<DB> | Kysely<DB>, run: NewRun): Promise<boolean> {
    const r = newRunRecord(run, new Date().toISOString());
    const res = await sql`
      INSERT INTO runs (id, parent_run_id, root_run_id, workflow, workflow_version, input, status,
                        forked_from_run_id, forked_from_step_id, overrides)
      VALUES (${r.id}, ${r.parentRunId}, ${r.rootRunId}, ${r.workflow}, ${r.workflowVersion},
              ${j(r.input)}::jsonb, 'queued', ${r.forkedFromRunId}, ${r.forkedFromStepId},
              ${r.overrides === null ? null : j(r.overrides)}::jsonb)
      ON CONFLICT (id) DO NOTHING`.execute(trx);
    return Number(res.numAffectedRows ?? 0) > 0;
  }

  async createRun(run: NewRun, initialEvents: NewEvent[] = []): Promise<RunRecord> {
    return this.db.transaction().execute(async (trx) => {
      const inserted = await this.insertRun(trx, run);
      if (inserted && initialEvents.length) {
        const locked = (await sql<RunsTable & { db_now: Date }>`
          SELECT *, now() AS db_now FROM runs WHERE id = ${run.id} FOR UPDATE`.execute(trx)).rows[0]!;
        const stored = await this.insertEvents(trx, run.id, 0, 0, initialEvents);
        const next = project(toRun(locked), stored, locked.db_now.toISOString());
        await this.writeProjection(trx, next);
      }
      const row = await trx.selectFrom('runs').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow();
      if (inserted) {
        await this.notify(trx, { kind: 'run', runId: row.id, rootRunId: row.root_run_id, status: row.status });
        await this.notify(trx, { kind: 'wake' });
      }
      return toRun(row);
    });
  }

  async getRun(id: string): Promise<RunRecord | null> {
    const r = await this.db.selectFrom('runs').selectAll().where('id', '=', id).executeTakeFirst();
    return r ? toRun(r) : null;
  }

  async listRuns(q: ListRunsQuery = {}): Promise<RunRecord[]> {
    let query = this.db.selectFrom('runs').selectAll();
    if (q.status) query = query.where('status', '=', q.status);
    if (q.rootsOnly) query = query.where('parent_run_id', 'is', null);
    if (q.rootRunId) query = query.where('root_run_id', '=', q.rootRunId);
    if (q.parentRunId) query = query.where('parent_run_id', '=', q.parentRunId);
    const rows = await query.orderBy('created_at', 'desc').orderBy('id').limit(q.limit ?? 1000).execute();
    return rows.map(toRun);
  }

  // ---- events ----

  async loadEvents(runId: string, afterSeq = -1): Promise<StoredEvent[]> {
    const rows = await this.db
      .selectFrom('events')
      .selectAll()
      .where('run_id', '=', runId)
      .where('seq', '>', afterSeq)
      .orderBy('seq')
      .execute();
    return rows.map(toEvent);
  }

  private async insertEvents(
    trx: Transaction<DB>,
    runId: string,
    firstSeq: number,
    epoch: number,
    events: NewEvent[],
  ): Promise<StoredEvent[]> {
    if (!events.length) return [];
    const values = events.map(
      (e, i) => sql`(${runId}, ${firstSeq + i}, ${e.type}, ${e.stepId ?? null}, ${e.stepName ?? null},
                    ${e.stepKind ?? null}, ${j(e.payload)}::jsonb, ${epoch}, ${e.source ?? 'trusted'},
                    ${e.taint ?? []}::text[])`,
    );
    const res = await sql<EventsTable>`
      INSERT INTO events (run_id, seq, type, step_id, step_name, step_kind, payload, lease_epoch, source, taint)
      VALUES ${sql.join(values)}
      RETURNING *`.execute(trx);
    return res.rows.sort((a, b) => a.seq - b.seq).map(toEvent);
  }

  private async writeProjection(trx: Transaction<DB>, r: RunRecord): Promise<void> {
    await sql`
      UPDATE runs SET
        status = ${r.status}, next_seq = ${r.nextSeq},
        result = ${r.result === null ? null : j(r.result)}::jsonb,
        error = ${r.error === null ? null : j(r.error)}::jsonb,
        cost_usd = ${r.costUsd}, input_tokens = ${r.inputTokens}, output_tokens = ${r.outputTokens},
        llm_calls = ${r.llmCalls}, lease_owner = ${r.leaseOwner},
        lease_expires_at = ${r.leaseExpiresAt}::timestamptz, wake_at = ${r.wakeAt}::timestamptz,
        wake_requested = ${r.wakeRequested}, completed_at = ${r.completedAt}::timestamptz,
        updated_at = now()
      WHERE id = ${r.id}`.execute(trx);
  }

  async appendEvents(
    runId: string,
    epoch: number,
    events: NewEvent[],
    effects: AppendEffects = {},
  ): Promise<StoredEvent[]> {
    return this.db.transaction().execute(async (trx) => {
      // Row lock serializes appends per run; the epoch check is the fence.
      const row = (await sql<RunsTable & { db_now: Date }>`
        SELECT *, now() AS db_now FROM runs WHERE id = ${runId} FOR UPDATE`.execute(trx)).rows[0];
      if (!row || Number(row.lease_epoch) !== epoch || row.status !== 'running') {
        throw new LeaseLostError(runId, epoch);
      }
      const run = toRun(row);
      const stored = await this.insertEvents(trx, runId, run.nextSeq, epoch, events);
      for (const child of effects.createRuns ?? []) {
        if (await this.insertRun(trx, child)) {
          await this.notify(trx, { kind: 'run', runId: child.id, rootRunId: child.rootRunId ?? child.id, status: 'queued' });
          await this.notify(trx, { kind: 'wake' });
        }
      }
      for (const s of effects.createSignals ?? []) {
        await sql`
          INSERT INTO signals (run_id, key, step_id, kind, status, request, timeout_at)
          VALUES (${runId}, ${s.key}, ${s.stepId}, ${s.kind}, 'pending', ${j(s.request)}::jsonb, ${s.timeoutAt}::timestamptz)
          ON CONFLICT (run_id, key) DO NOTHING`.execute(trx);
        await this.notify(trx, { kind: 'signals', runId });
      }
      const next = project(run, stored, row.db_now.toISOString());
      await this.writeProjection(trx, next);
      if (stored.some(isTerminalEvent) && next.parentRunId) await this.wake(trx, next.parentRunId);
      await this.notify(trx, {
        kind: 'run',
        runId,
        rootRunId: next.rootRunId,
        status: next.status,
        seq: next.nextSeq - 1,
      });
      return stored;
    });
  }

  // ---- leasing ----

  async claimRun(workerId: string, leaseMs: number): Promise<Claim | null> {
    const res = await sql<RunsTable & { db_now: Date }>`
      WITH candidate AS (
        SELECT id FROM runs
        WHERE status = 'queued'
           OR (status = 'running'   AND lease_expires_at < now())
           OR (status = 'suspended' AND wake_at IS NOT NULL AND wake_at <= now())
        ORDER BY created_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE runs r SET
        status = 'running',
        lease_owner = ${workerId},
        lease_epoch = r.lease_epoch + 1,
        lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000}),
        wake_requested = false,
        claims = r.claims + 1,
        updated_at = now()
      FROM candidate
      WHERE r.id = candidate.id
      RETURNING r.*, now() AS db_now`.execute(this.db);
    const row = res.rows[0];
    if (!row) return null;
    await this.notifyNow({ kind: 'run', runId: row.id, rootRunId: row.root_run_id, status: 'running' });
    return { run: toRun(row), dbNow: row.db_now.toISOString() };
  }

  async heartbeat(runId: string, epoch: number, leaseMs: number) {
    const res = await sql<{ cancel_requested: boolean }>`
      UPDATE runs SET lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000})
      WHERE id = ${runId} AND lease_epoch = ${epoch} AND status = 'running'
      RETURNING cancel_requested`.execute(this.db);
    const row = res.rows[0];
    if (row) return { ok: true, cancelRequested: row.cancel_requested };
    const r = await this.getRun(runId);
    return { ok: false, cancelRequested: r?.cancelRequested ?? false };
  }

  async suspendRun(
    runId: string,
    epoch: number,
    wakeAt: string | null,
    event: NewEvent,
  ): Promise<'suspended' | 'requeued'> {
    return this.db.transaction().execute(async (trx) => {
      const row = (await sql<RunsTable>`SELECT * FROM runs WHERE id = ${runId} FOR UPDATE`.execute(trx)).rows[0];
      if (!row || Number(row.lease_epoch) !== epoch || row.status !== 'running') {
        throw new LeaseLostError(runId, epoch);
      }
      const stored = await this.insertEvents(trx, runId, row.next_seq, epoch, [event]);
      // If a wake arrived while we were executing, re-queue instead of parking (no lost wakeup).
      const requeue = row.wake_requested || row.cancel_requested;
      const status = requeue ? 'queued' : 'suspended';
      await sql`
        UPDATE runs SET status = ${status}, wake_at = ${wakeAt}::timestamptz, lease_owner = NULL,
          lease_expires_at = NULL, wake_requested = false, next_seq = ${stored[0]!.seq + 1}, updated_at = now()
        WHERE id = ${runId}`.execute(trx);
      await this.notify(trx, { kind: 'run', runId, rootRunId: row.root_run_id, status, seq: stored[0]!.seq });
      if (requeue) await this.notify(trx, { kind: 'wake' });
      return requeue ? 'requeued' : 'suspended';
    });
  }

  async releaseRun(runId: string, epoch: number): Promise<void> {
    const res = await sql<{ root_run_id: string }>`
      UPDATE runs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
      WHERE id = ${runId} AND lease_epoch = ${epoch} AND status = 'running'
      RETURNING root_run_id`.execute(this.db);
    if (res.rows[0]) {
      await this.notifyNow({ kind: 'run', runId, rootRunId: res.rows[0].root_run_id, status: 'queued' });
      await this.notifyNow({ kind: 'wake' });
    }
  }

  private async wake(trx: Transaction<DB> | Kysely<DB>, runId: string): Promise<void> {
    const res = await sql<{ root_run_id: string; status: RunStatus }>`
      UPDATE runs SET
        wake_requested = true,
        wake_at = CASE WHEN status = 'suspended' THEN NULL ELSE wake_at END,
        status = CASE WHEN status = 'suspended' THEN 'queued' ELSE status END,
        updated_at = now()
      WHERE id = ${runId} AND status NOT IN ('completed','failed','cancelled')
      RETURNING root_run_id, status`.execute(trx);
    const row = res.rows[0];
    if (row) {
      await this.notify(trx, { kind: 'run', runId, rootRunId: row.root_run_id, status: row.status });
      await this.notify(trx, { kind: 'wake' });
    }
  }

  async wakeRun(runId: string): Promise<void> {
    await this.db.transaction().execute((trx) => this.wake(trx, runId));
  }

  async requestCancel(runId: string): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const res = await sql`
        UPDATE runs SET cancel_requested = true, updated_at = now()
        WHERE id = ${runId} AND status NOT IN ('completed','failed','cancelled')`.execute(trx);
      if (Number(res.numAffectedRows ?? 0) === 0) return false;
      await this.wake(trx, runId);
      return true;
    });
  }

  // ---- signals ----

  async getSignal(runId: string, key: string): Promise<Signal | null> {
    const r = await this.db
      .selectFrom('signals')
      .selectAll()
      .where('run_id', '=', runId)
      .where('key', '=', key)
      .executeTakeFirst();
    return r ? toSignal(r) : null;
  }

  async listSignals(q: { status?: 'pending' | 'resolved'; runId?: string } = {}): Promise<Signal[]> {
    let query = this.db.selectFrom('signals').selectAll();
    if (q.status) query = query.where('status', '=', q.status);
    if (q.runId) query = query.where('run_id', '=', q.runId);
    return (await query.orderBy('created_at').execute()).map(toSignal);
  }

  async resolveSignal(runId: string, key: string, res: SignalResolution) {
    return this.db.transaction().execute(async (trx) => {
      // Conditional update: exactly one concurrent resolution wins.
      const upd = await sql`
        UPDATE signals SET status = 'resolved', decision = ${res.decision},
          result = ${j(res.result ?? null)}::jsonb, resolved_by = ${res.by ?? null},
          note = ${res.note ?? null}, resolved_at = now()
        WHERE run_id = ${runId} AND key = ${key} AND status = 'pending'`.execute(trx);
      if (Number(upd.numAffectedRows ?? 0) === 0) {
        const exists = await trx
          .selectFrom('signals')
          .select('status')
          .where('run_id', '=', runId)
          .where('key', '=', key)
          .executeTakeFirst();
        return exists ? ('already_resolved' as const) : ('not_found' as const);
      }
      await this.notify(trx, { kind: 'signals', runId });
      await this.wake(trx, runId);
      return 'resolved' as const;
    });
  }

  // ---- workers ----

  async registerWorker(w: { id: string; pid?: number | null; host?: string | null }): Promise<void> {
    await sql`
      INSERT INTO workers (id, pid, host) VALUES (${w.id}, ${w.pid ?? null}, ${w.host ?? null})
      ON CONFLICT (id) DO UPDATE SET pid = EXCLUDED.pid, host = EXCLUDED.host,
        started_at = now(), last_heartbeat = now()`.execute(this.db);
    await this.notifyNow({ kind: 'workers' });
  }

  async workerHeartbeat(id: string, activeRuns: number): Promise<void> {
    await sql`UPDATE workers SET last_heartbeat = now(), active_runs = ${activeRuns} WHERE id = ${id}`.execute(this.db);
  }

  async removeWorker(id: string): Promise<void> {
    await sql`DELETE FROM workers WHERE id = ${id}`.execute(this.db);
    await this.notifyNow({ kind: 'workers' });
  }

  private async selectWorkers(id?: string): Promise<WorkerInfo[]> {
    const res = await sql<WorkersTable & { age_ms: number }>`
      SELECT *, (EXTRACT(EPOCH FROM (now() - last_heartbeat)) * 1000)::float8 AS age_ms
      FROM workers ${id ? sql`WHERE id = ${id}` : sql``} ORDER BY started_at`.execute(this.db);
    return res.rows.map((w) => ({
      id: w.id,
      pid: w.pid,
      host: w.host,
      startedAt: w.started_at.toISOString(),
      lastHeartbeat: w.last_heartbeat.toISOString(),
      activeRuns: w.active_runs,
      heartbeatAgeMs: Math.round(Number(w.age_ms)),
    }));
  }

  listWorkers(): Promise<WorkerInfo[]> {
    return this.selectWorkers();
  }

  async getWorker(id: string): Promise<WorkerInfo | null> {
    return (await this.selectWorkers(id))[0] ?? null;
  }

  // ---- notifications ----

  private async notify(trx: Transaction<DB> | Kysely<DB>, n: StoreNotification): Promise<void> {
    // Delivered on commit only.
    await sql`SELECT pg_notify(${CHANNEL}, ${JSON.stringify(n)})`.execute(trx);
  }

  private notifyNow(n: StoreNotification): Promise<void> {
    return this.notify(this.db, n);
  }

  async subscribe(listener: (n: StoreNotification) => void) {
    this.listeners.add(listener);
    if (!this.listenReady) this.listenReady = this.startListening();
    await this.listenReady;
    return async () => {
      this.listeners.delete(listener);
    };
  }

  private async startListening(): Promise<void> {
    const client = new pg.Client({ connectionString: this.opts.connectionString });
    client.on('error', () => {
      // Connection dropped: listeners fall back to polling until a new subscribe.
      this.listenClient = null;
      this.listenReady = null;
    });
    client.on('notification', (msg) => {
      if (msg.channel !== CHANNEL || !msg.payload) return;
      let n: StoreNotification;
      try {
        n = JSON.parse(msg.payload) as StoreNotification;
      } catch {
        return;
      }
      for (const l of this.listeners) l(n);
    });
    await client.connect();
    await client.query(`LISTEN ${CHANNEL}`);
    this.listenClient = client;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    await this.listenClient?.end().catch(() => {});
    await this.db.destroy();
  }
}

export { toJson };
