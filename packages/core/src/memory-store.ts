// In-memory Store with an injectable clock. Used by unit tests and the crash-simulation property
// test. It implements the same semantics as PgStore and passes the same contract suite.
import { LeaseLostError } from './errors.ts';
import { isTerminalEvent, type NewEvent, type StoredEvent } from './events.ts';
import { toJson } from './json.ts';
import { newRunRecord, project } from './projection.ts';
import {
  isTerminalStatus,
  type AppendEffects,
  type Claim,
  type ListRunsQuery,
  type NewRun,
  type RunRecord,
  type Signal,
  type SignalResolution,
  type Store,
  type StoreNotification,
  type WorkerInfo,
} from './store.ts';

interface WorkerRow {
  id: string;
  pid: number | null;
  host: string | null;
  startedAt: number;
  lastHeartbeat: number;
  activeRuns: number;
}

const clone = <T>(v: T): T => structuredClone(v);

export class MemoryStore implements Store {
  private readonly runs = new Map<string, RunRecord>();
  private readonly events = new Map<string, StoredEvent[]>();
  private readonly signals = new Map<string, Signal>();
  private readonly workers = new Map<string, WorkerRow>();
  private readonly listeners = new Set<(n: StoreNotification) => void>();
  /** Appends attempted with a stale epoch (for tests). */
  rejectedAppends = 0;

  constructor(private readonly clock: () => number = Date.now) {}

  private iso(offsetMs = 0): string {
    return new Date(this.clock() + offsetMs).toISOString();
  }

  private emit(n: StoreNotification): void {
    for (const l of this.listeners) queueMicrotask(() => l(n));
  }

  async now(): Promise<Date> {
    return new Date(this.clock());
  }

  async createRun(run: NewRun, initialEvents: NewEvent[] = []): Promise<RunRecord> {
    const existing = this.runs.get(run.id);
    if (existing) return clone(existing);
    this.createRunSync(run, initialEvents);
    return clone(this.runs.get(run.id)!);
  }

  private createRunSync(run: NewRun, initialEvents: NewEvent[] = []): void {
    if (this.runs.has(run.id)) return;
    const now = this.iso();
    let rec = newRunRecord(toJson(run), now);
    const stored = initialEvents.map((e, i) => this.toStored(run.id, i, 0, e, now));
    rec = project(rec, stored, now);
    this.runs.set(run.id, rec);
    this.events.set(run.id, stored);
    this.emit({ kind: 'run', runId: rec.id, rootRunId: rec.rootRunId, status: rec.status });
    this.emit({ kind: 'wake' });
  }

  private toStored(runId: string, seq: number, epoch: number, e: NewEvent, now: string): StoredEvent {
    return {
      ...toJson(e),
      runId,
      seq,
      stepId: e.stepId ?? null,
      stepName: e.stepName ?? null,
      stepKind: e.stepKind ?? null,
      leaseEpoch: epoch,
      source: e.source ?? 'trusted',
      taint: e.taint ?? [],
      createdAt: now,
    } as StoredEvent;
  }

  async getRun(id: string): Promise<RunRecord | null> {
    const r = this.runs.get(id);
    return r ? clone(r) : null;
  }

  async listRuns(q: ListRunsQuery = {}): Promise<RunRecord[]> {
    let rows = [...this.runs.values()];
    if (q.status) rows = rows.filter((r) => r.status === q.status);
    if (q.rootsOnly) rows = rows.filter((r) => r.parentRunId === null);
    if (q.rootRunId) rows = rows.filter((r) => r.rootRunId === q.rootRunId);
    if (q.parentRunId) rows = rows.filter((r) => r.parentRunId === q.parentRunId);
    rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return clone(rows.slice(0, q.limit ?? 1000));
  }

  async loadEvents(runId: string, afterSeq = -1): Promise<StoredEvent[]> {
    return clone((this.events.get(runId) ?? []).filter((e) => e.seq > afterSeq));
  }

  async appendEvents(
    runId: string,
    epoch: number,
    events: NewEvent[],
    effects: AppendEffects = {},
  ): Promise<StoredEvent[]> {
    const run = this.runs.get(runId);
    if (!run || run.leaseEpoch !== epoch || run.status !== 'running') {
      this.rejectedAppends++;
      throw new LeaseLostError(runId, epoch);
    }
    const now = this.iso();
    const log = this.events.get(runId)!;
    const stored = events.map((e, i) => this.toStored(runId, run.nextSeq + i, epoch, e, now));
    log.push(...stored);
    for (const child of effects.createRuns ?? []) this.createRunSync(child);
    for (const s of effects.createSignals ?? []) {
      const k = `${runId}\u0000${s.key}`;
      if (!this.signals.has(k)) {
        this.signals.set(k, {
          runId,
          key: s.key,
          stepId: s.stepId,
          kind: s.kind,
          status: 'pending',
          request: toJson(s.request),
          decision: null,
          result: null,
          resolvedBy: null,
          note: null,
          timeoutAt: s.timeoutAt,
          createdAt: now,
          resolvedAt: null,
        });
        this.emit({ kind: 'signals', runId });
      }
    }
    const next = project(run, stored, now);
    this.runs.set(runId, next);
    if (stored.some(isTerminalEvent) && next.parentRunId) this.wakeSync(next.parentRunId);
    this.emit({
      kind: 'run',
      runId,
      rootRunId: next.rootRunId,
      status: next.status,
      seq: next.nextSeq - 1,
    });
    return clone(stored);
  }

  async claimRun(workerId: string, leaseMs: number): Promise<Claim | null> {
    const now = this.clock();
    const candidates = [...this.runs.values()]
      .filter(
        (r) =>
          r.status === 'queued' ||
          (r.status === 'running' && r.leaseExpiresAt !== null && Date.parse(r.leaseExpiresAt) < now) ||
          (r.status === 'suspended' && r.wakeAt !== null && Date.parse(r.wakeAt) <= now),
      )
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    const r = candidates[0];
    if (!r) return null;
    const claimed: RunRecord = {
      ...r,
      status: 'running',
      leaseOwner: workerId,
      leaseEpoch: r.leaseEpoch + 1,
      leaseExpiresAt: this.iso(leaseMs),
      wakeRequested: false,
      claims: r.claims + 1,
      updatedAt: this.iso(),
    };
    this.runs.set(r.id, claimed);
    this.emit({ kind: 'run', runId: r.id, rootRunId: r.rootRunId, status: 'running' });
    return { run: clone(claimed), dbNow: this.iso() };
  }

  async heartbeat(runId: string, epoch: number, leaseMs: number) {
    const r = this.runs.get(runId);
    if (!r || r.leaseEpoch !== epoch || r.status !== 'running') {
      return { ok: false, cancelRequested: r?.cancelRequested ?? false };
    }
    r.leaseExpiresAt = this.iso(leaseMs);
    return { ok: true, cancelRequested: r.cancelRequested };
  }

  async suspendRun(
    runId: string,
    epoch: number,
    wakeAt: string | null,
    event: NewEvent,
  ): Promise<'suspended' | 'requeued'> {
    const r = this.runs.get(runId);
    if (!r || r.leaseEpoch !== epoch || r.status !== 'running') {
      this.rejectedAppends++;
      throw new LeaseLostError(runId, epoch);
    }
    const now = this.iso();
    const stored = this.toStored(runId, r.nextSeq, epoch, event, now);
    this.events.get(runId)!.push(stored);
    const requeue = r.wakeRequested || r.cancelRequested;
    const next: RunRecord = {
      ...project(r, [stored], now),
      status: requeue ? 'queued' : 'suspended',
      wakeAt,
      leaseOwner: null,
      leaseExpiresAt: null,
      wakeRequested: false,
    };
    this.runs.set(runId, next);
    this.emit({ kind: 'run', runId, rootRunId: r.rootRunId, status: next.status, seq: stored.seq });
    if (requeue) this.emit({ kind: 'wake' });
    return requeue ? 'requeued' : 'suspended';
  }

  async releaseRun(runId: string, epoch: number): Promise<void> {
    const r = this.runs.get(runId);
    if (!r || r.leaseEpoch !== epoch || r.status !== 'running') return;
    Object.assign(r, { status: 'queued', leaseOwner: null, leaseExpiresAt: null, updatedAt: this.iso() });
    this.emit({ kind: 'run', runId, rootRunId: r.rootRunId, status: 'queued' });
    this.emit({ kind: 'wake' });
  }

  private wakeSync(runId: string): void {
    const r = this.runs.get(runId);
    if (!r || isTerminalStatus(r.status)) return;
    r.wakeRequested = true;
    if (r.status === 'suspended') {
      r.status = 'queued';
      r.wakeAt = null;
    }
    r.updatedAt = this.iso();
    this.emit({ kind: 'run', runId, rootRunId: r.rootRunId, status: r.status });
    this.emit({ kind: 'wake' });
  }

  async wakeRun(runId: string): Promise<void> {
    this.wakeSync(runId);
  }

  async requestCancel(runId: string): Promise<boolean> {
    const r = this.runs.get(runId);
    if (!r || isTerminalStatus(r.status)) return false;
    r.cancelRequested = true;
    this.wakeSync(runId);
    return true;
  }

  async getSignal(runId: string, key: string): Promise<Signal | null> {
    const s = this.signals.get(`${runId}\u0000${key}`);
    return s ? clone(s) : null;
  }

  async listSignals(q: { status?: 'pending' | 'resolved'; runId?: string } = {}): Promise<Signal[]> {
    return clone(
      [...this.signals.values()].filter(
        (s) => (!q.status || s.status === q.status) && (!q.runId || s.runId === q.runId),
      ),
    );
  }

  async resolveSignal(runId: string, key: string, res: SignalResolution) {
    const s = this.signals.get(`${runId}\u0000${key}`);
    if (!s) return 'not_found' as const;
    if (s.status === 'resolved') return 'already_resolved' as const;
    Object.assign(s, {
      status: 'resolved',
      decision: res.decision,
      result: toJson(res.result ?? null),
      resolvedBy: res.by ?? null,
      note: res.note ?? null,
      resolvedAt: this.iso(),
    });
    this.emit({ kind: 'signals', runId });
    this.wakeSync(runId);
    return 'resolved' as const;
  }

  async registerWorker(w: { id: string; pid?: number | null; host?: string | null }): Promise<void> {
    const now = this.clock();
    this.workers.set(w.id, {
      id: w.id,
      pid: w.pid ?? null,
      host: w.host ?? null,
      startedAt: now,
      lastHeartbeat: now,
      activeRuns: 0,
    });
    this.emit({ kind: 'workers' });
  }

  async workerHeartbeat(id: string, activeRuns: number): Promise<void> {
    const w = this.workers.get(id);
    if (!w) return;
    w.lastHeartbeat = this.clock();
    w.activeRuns = activeRuns;
  }

  async removeWorker(id: string): Promise<void> {
    this.workers.delete(id);
    this.emit({ kind: 'workers' });
  }

  private workerInfo(w: WorkerRow): WorkerInfo {
    return {
      id: w.id,
      pid: w.pid,
      host: w.host,
      startedAt: new Date(w.startedAt).toISOString(),
      lastHeartbeat: new Date(w.lastHeartbeat).toISOString(),
      activeRuns: w.activeRuns,
      heartbeatAgeMs: this.clock() - w.lastHeartbeat,
    };
  }

  async listWorkers(): Promise<WorkerInfo[]> {
    return [...this.workers.values()].map((w) => this.workerInfo(w));
  }

  async getWorker(id: string): Promise<WorkerInfo | null> {
    const w = this.workers.get(id);
    return w ? this.workerInfo(w) : null;
  }

  async subscribe(listener: (n: StoreNotification) => void) {
    this.listeners.add(listener);
    return async () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}
