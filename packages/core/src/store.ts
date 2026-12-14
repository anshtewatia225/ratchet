// The storage contract. Two implementations: MemoryStore (tests, simulation) and PgStore.
// Both must pass the same contract suite (packages/core/test/store-contract.ts).
import type { ApprovalDecision, ApprovalKind, NewEvent, StoredEvent } from './events.ts';
import type { SerializedError } from './errors.ts';

export type RunStatus = 'queued' | 'running' | 'suspended' | 'completed' | 'failed' | 'cancelled';
export const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(['completed', 'failed', 'cancelled']);
export const isTerminalStatus = (s: RunStatus) => TERMINAL_STATUSES.has(s);

/** Fork overrides, applied only to steps executed live in the forked run. */
export interface RunOverrides {
  llm?: Record<string, { model?: string; system?: string; temperature?: number }>;
}

export interface RunRecord {
  id: string;
  parentRunId: string | null;
  rootRunId: string;
  workflow: string;
  workflowVersion: number;
  input: unknown;
  status: RunStatus;
  leaseOwner: string | null;
  leaseEpoch: number;
  leaseExpiresAt: string | null;
  wakeAt: string | null;
  wakeRequested: boolean;
  cancelRequested: boolean;
  nextSeq: number;
  forkedFromRunId: string | null;
  forkedFromStepId: string | null;
  overrides: RunOverrides | null;
  result: unknown;
  error: SerializedError | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  llmCalls: number;
  claims: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface NewRun {
  id: string;
  parentRunId?: string | null;
  rootRunId?: string | null;
  workflow: string;
  workflowVersion: number;
  input: unknown;
  forkedFromRunId?: string | null;
  forkedFromStepId?: string | null;
  overrides?: RunOverrides | null;
}

export interface NewSignal {
  /** Unique per run. Usually the step id. */
  key: string;
  stepId: string;
  kind: ApprovalKind;
  request: unknown;
  timeoutAt: string | null;
}

export interface Signal {
  runId: string;
  key: string;
  stepId: string;
  kind: ApprovalKind;
  status: 'pending' | 'resolved';
  request: unknown;
  decision: ApprovalDecision | null;
  result: unknown;
  resolvedBy: string | null;
  note: string | null;
  timeoutAt: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface SignalResolution {
  decision: ApprovalDecision;
  by?: string | null;
  note?: string | null;
  result?: unknown;
}

/** Side effects committed atomically with an append. */
export interface AppendEffects {
  /** Child runs, created idempotently (ON CONFLICT DO NOTHING). */
  createRuns?: NewRun[];
  /** Approval signals, created idempotently. */
  createSignals?: NewSignal[];
}

export interface Claim {
  run: RunRecord;
  /** Database time at the moment of the claim. All time decisions use DB time. */
  dbNow: string;
}

export interface WorkerInfo {
  id: string;
  pid: number | null;
  host: string | null;
  startedAt: string;
  lastHeartbeat: string;
  activeRuns: number;
  /** Seconds since last heartbeat, computed with DB time. */
  heartbeatAgeMs: number;
}

export type StoreNotification =
  | { kind: 'run'; runId: string; rootRunId: string; status?: RunStatus; seq?: number }
  | { kind: 'wake' }
  | { kind: 'workers' }
  | { kind: 'signals'; runId: string };

export interface ListRunsQuery {
  status?: RunStatus;
  rootsOnly?: boolean;
  rootRunId?: string;
  parentRunId?: string;
  limit?: number;
}

export interface Store {
  /** Database time. */
  now(): Promise<Date>;

  /** Creates a queued run. Idempotent on id: returns the existing run if it exists. */
  createRun(run: NewRun, initialEvents?: NewEvent[]): Promise<RunRecord>;
  getRun(id: string): Promise<RunRecord | null>;
  listRuns(q?: ListRunsQuery): Promise<RunRecord[]>;

  loadEvents(runId: string, afterSeq?: number): Promise<StoredEvent[]>;

  /**
   * Appends events atomically, fenced by lease epoch: rejects with LeaseLostError if the run's
   * current epoch differs. Updates the `runs` projection in the same transaction. A terminal event
   * releases the lease and wakes the parent run.
   */
  appendEvents(
    runId: string,
    epoch: number,
    events: NewEvent[],
    effects?: AppendEffects,
  ): Promise<StoredEvent[]>;

  /** Leases one claimable run (queued, lease expired, or suspended past wake_at). */
  claimRun(workerId: string, leaseMs: number): Promise<Claim | null>;
  /** Extends the lease. ok=false means the lease is gone (another worker has it). */
  heartbeat(
    runId: string,
    epoch: number,
    leaseMs: number,
  ): Promise<{ ok: boolean; cancelRequested: boolean }>;
  /**
   * Releases the lease and parks the run. If a wake arrived while the run was executing
   * (wake_requested), the run is re-queued instead, so no wakeup is lost.
   */
  suspendRun(
    runId: string,
    epoch: number,
    wakeAt: string | null,
    event: NewEvent,
  ): Promise<'suspended' | 'requeued'>;
  /** Gives the lease back without suspending (graceful shutdown). */
  releaseRun(runId: string, epoch: number): Promise<void>;
  /** Marks a run as needing another execution (e.g. a child finished). */
  wakeRun(runId: string): Promise<void>;
  requestCancel(runId: string): Promise<boolean>;

  getSignal(runId: string, key: string): Promise<Signal | null>;
  listSignals(q?: { status?: 'pending' | 'resolved'; runId?: string }): Promise<Signal[]>;
  /** Conditional: only the first resolution wins. Wakes the run. */
  resolveSignal(
    runId: string,
    key: string,
    res: SignalResolution,
  ): Promise<'resolved' | 'already_resolved' | 'not_found'>;

  registerWorker(w: { id: string; pid?: number | null; host?: string | null }): Promise<void>;
  workerHeartbeat(id: string, activeRuns: number): Promise<void>;
  removeWorker(id: string): Promise<void>;
  listWorkers(): Promise<WorkerInfo[]>;
  getWorker(id: string): Promise<WorkerInfo | null>;

  /** Change notifications (best-effort hints; consumers must also poll). */
  subscribe(listener: (n: StoreNotification) => void): Promise<() => Promise<void>>;

  close(): Promise<void>;
}
