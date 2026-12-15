// The executor runs one leased run. It re-executes the workflow function from the top; every ctx
// call gets a deterministic step id and either returns its journaled result (replay) or executes
// live and appends the result (fenced by lease epoch).
//
// Waiting (approvals, children, long sleeps) does NOT throw. A waiting op returns a promise that
// never resolves and registers itself as "blocked". When nothing is in flight and something is
// blocked, the run is quiescent: we suspend it and release the lease. The abandoned promise
// chain is garbage collected. This lets parallel branches all reach their wait points before the
// run suspends, and user try/catch cannot swallow the suspension (see docs/adr/0006).
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import type { ApprovalResult, StepFnContext, StepOptions, WorkflowContext } from './context.ts';
import {
  ChildFailedError,
  LeaseLostError,
  LlmProviderError,
  NonDeterminismError,
  ReplayDivergenceError,
  StepFailedError,
  ToolArgsError,
  ToolDeniedError,
  serializeError,
  type SerializedError,
} from './errors.ts';
import type { EventType, NewEvent, PayloadOf, StepKind, StoredEvent } from './events.ts';
import { Journal, type StepRecord } from './journal.ts';
import { sleep, toJson } from './json.ts';
import type { LlmProvider, LlmRequest, LlmResponse, PricingFn } from './llm.ts';
import {
  isTerminalStatus,
  type AppendEffects,
  type Claim,
  type RunRecord,
  type Signal,
  type Store,
} from './store.ts';
import type { GuardDecision, ToolCall, ToolDefinition, ToolGuard, ToolMiddleware } from './tool.ts';
import type { Registry } from './workflow.ts';

export interface ExecutionHooks {
  /** Called before every write. Fault injection uses this to crash or freeze the process. */
  beforeAppend?(info: { runId: string; epoch: number; events: NewEvent[] }): void | Promise<void>;
  /** Called after every committed write. */
  afterAppend?(info: { runId: string; epoch: number; events: StoredEvent[] }): void | Promise<void>;
}

export interface ExecutorDeps {
  store: Store;
  registry: Registry;
  providers?: Record<string, LlmProvider>;
  defaultProvider?: string;
  pricing?: PricingFn;
  toolMiddleware?: ToolMiddleware[];
  toolGuards?: ToolGuard[];
  hooks?: ExecutionHooks;
  /** Sleeps up to this long wait in-process; longer ones suspend the run. Default 2000. */
  inlineSleepMaxMs?: number;
  /** Base for exponential retry backoff. Default 250. */
  backoffBaseMs?: number;
  /** Max attempts for retryable LLM errors. Default 5. */
  llmMaxAttempts?: number;
  /** Fail the run if workflow code awaits something that is not a ctx op for this long. */
  idleTimeoutMs?: number;
  logger?: (msg: string, data?: Record<string, unknown>) => void;
}

export type ExecutionStatus =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'suspended'
  | 'requeued'
  | 'released'
  | 'abandoned';

export interface ExecutionOutcome {
  runId: string;
  status: ExecutionStatus;
  reason?: string;
  error?: SerializedError;
  /** Replay mode only: the terminal event the replay produced. */
  replayTerminal?: NewEvent | null;
}

/** Internal: the execution is stopping; the op must never resolve. */
class HaltError extends Error {}
const HALT = Symbol('halt');
const never = <T>(): Promise<T> => new Promise<T>(() => {});

type Decision<T> = { kind: 'done'; value: T } | { kind: 'block'; key: string; wakeAt: number | null };
const done = <T>(value: T): Decision<T> => ({ kind: 'done', value });
const blockOn = <T>(key: string, wakeAt: number | null): Decision<T> => ({ kind: 'block', key, wakeAt });

export class RunExecution {
  readonly runId: string;
  readonly epoch: number;
  readonly outcome: Promise<ExecutionOutcome>;

  private journal = new Journal();
  readonly run: RunRecord;
  private readonly dbBase: number;
  private readonly perfBase: number;
  private appendChain: Promise<unknown> = Promise.resolve();
  private inFlight = 0;
  private readonly blocked = new Map<string, number | null>();
  private readonly visited = new Set<string>();
  private settled: { ok: true; value: unknown } | { ok: false; error: unknown } | null = null;
  private failRun: Error | null = null;
  private abandonReason: string | null = null;
  private cancelReason: string | null = null;
  private releaseRequested = false;
  private halted = false;
  private finishing = false;
  private finished = false;
  private started = false;
  private scheduled = false;
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly abort = new AbortController();
  private resolveOutcome!: (o: ExecutionOutcome) => void;
  private replayTerminal: NewEvent | null = null;

  constructor(
    private readonly deps: ExecutorDeps,
    claim: Claim,
    private readonly mode: 'live' | 'replay' = 'live',
    private readonly preloaded?: StoredEvent[],
  ) {
    this.run = claim.run;
    this.runId = claim.run.id;
    this.epoch = claim.run.leaseEpoch;
    this.dbBase = Date.parse(claim.dbNow);
    this.perfBase = performance.now();
    this.outcome = new Promise((r) => (this.resolveOutcome = r));
  }

  // ---- external controls (called by the worker) ----

  /** Heartbeat found the lease gone: stop immediately, write nothing. */
  leaseLost(): void {
    this.abandon('lease lost');
  }

  requestCancel(): void {
    this.cancelReason ??= 'cancel requested';
    this.schedule();
  }

  /** Graceful shutdown: finish in-flight ops, then give the lease back. */
  release(): void {
    this.releaseRequested = true;
    this.schedule();
  }

  get isFinished(): boolean {
    return this.finished;
  }

  async start(): Promise<ExecutionOutcome> {
    if (this.started) return this.outcome;
    this.started = true;
    try {
      const events = this.preloaded ?? (await this.deps.store.loadEvents(this.runId));
      this.journal = Journal.from(events);
    } catch (e) {
      this.finish({ status: 'abandoned', reason: `load failed: ${(e as Error).message}` });
      return this.outcome;
    }
    const term = this.journal.terminal;
    if (term) {
      const status =
        term.type === 'RunCompleted' ? 'completed' : term.type === 'RunFailed' ? 'failed' : 'cancelled';
      this.finish({ status, reason: 'already terminal' });
      return this.outcome;
    }
    const def = this.deps.registry.get(this.run.workflow, this.run.workflowVersion);
    if (!def) {
      this.failRun = new Error(
        `workflow ${this.run.workflow}@${this.run.workflowVersion} is not registered on this worker`,
      );
      this.schedule();
      return this.outcome;
    }
    if (this.mode === 'live' && this.run.cancelRequested) {
      this.cancelReason = 'cancel requested';
      this.schedule();
      return this.outcome;
    }
    if (this.mode === 'live' && !this.journal.runStarted) {
      try {
        await this.append([
          {
            type: 'RunStarted',
            payload: { workflow: def.name, version: def.version, input: toJson(this.run.input) },
          },
        ]);
      } catch {
        return this.outcome;
      }
    }
    const root = new Ctx(this, '');
    Promise.resolve()
      .then(() => def.fn(root, this.run.input))
      .then(
        (value) => {
          this.settled = { ok: true, value };
          this.schedule();
        },
        (error) => {
          this.settled = { ok: false, error };
          this.schedule();
        },
      );
    this.schedule();
    return this.outcome;
  }

  // ---- lifecycle ----

  private schedule(): void {
    if (this.scheduled || this.finished) return;
    this.scheduled = true;
    // setImmediate runs after all pending microtasks, i.e. after workflow code has advanced as
    // far as it can with the results it has.
    setImmediate(() => {
      this.scheduled = false;
      void this.evaluate();
    });
  }

  private async evaluate(): Promise<void> {
    if (this.finished) return;
    if (this.abandonReason) {
      this.halt();
      this.finish({ status: 'abandoned', reason: this.abandonReason });
      return;
    }
    if (this.finishing) return;

    if (this.failRun || this.cancelReason || this.releaseRequested) {
      this.halt();
      this.abort.abort();
      if (this.inFlight > 0) return; // re-evaluated as in-flight ops drain
      this.finishing = true;
      if (this.failRun) {
        await this.terminal({ type: 'RunFailed', payload: { error: serializeError(this.failRun) } }, 'failed');
      } else if (this.cancelReason) {
        if (this.mode === 'live') {
          try {
            const kids = await this.deps.store.listRuns({ parentRunId: this.runId });
            for (const k of kids) if (!isTerminalStatus(k.status)) await this.deps.store.requestCancel(k.id);
          } catch (e) {
            this.finish({ status: 'abandoned', reason: `cancel children failed: ${(e as Error).message}` });
            return;
          }
        }
        await this.terminal({ type: 'RunCancelled', payload: { reason: this.cancelReason } }, 'cancelled');
      } else {
        try {
          await this.deps.store.releaseRun(this.runId, this.epoch);
          this.finish({ status: 'released' });
        } catch (e) {
          this.finish({ status: 'abandoned', reason: (e as Error).message });
        }
      }
      return;
    }

    if (this.settled) {
      if (this.inFlight > 0) return;
      this.halt();
      this.finishing = true;
      if (this.settled.ok) {
        const unvisited = [...this.journal.steps.values()].find((r) => !this.visited.has(r.stepId));
        if (unvisited) {
          const err = new NonDeterminismError(
            unvisited.stepId,
            `${unvisited.kind} "${unvisited.name}"`,
            'no call (the workflow returned without reaching it)',
          );
          await this.terminal({ type: 'RunFailed', payload: { error: serializeError(err) } }, 'failed');
        } else {
          await this.terminal(
            { type: 'RunCompleted', payload: { result: toJson(this.settled.value) } },
            'completed',
          );
        }
      } else {
        await this.terminal(
          { type: 'RunFailed', payload: { error: serializeError(this.settled.error) } },
          'failed',
        );
      }
      return;
    }

    if (this.inFlight === 0 && this.blocked.size > 0) {
      this.halt();
      this.finishing = true;
      await this.suspend();
      return;
    }

    if (this.inFlight === 0 && this.blocked.size === 0) {
      if (!this.idleTimer) {
        this.idleTimer = setTimeout(() => {
          this.idleTimer = undefined;
          if (this.inFlight === 0 && this.blocked.size === 0 && !this.settled && !this.finishing) {
            this.failRun ??= new Error(
              'workflow is awaiting a promise that is not a ctx operation (non-durable await)',
            );
            this.schedule();
          }
        }, this.deps.idleTimeoutMs ?? 60_000);
        this.idleTimer.unref?.();
      }
    } else if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private async terminal(event: NewEvent, status: ExecutionStatus): Promise<void> {
    if (this.mode === 'replay') {
      this.replayTerminal = event;
      this.finish({
        status,
        error: event.type === 'RunFailed' ? event.payload.error : undefined,
      });
      return;
    }
    try {
      await this.append([event]);
      this.finish({
        status,
        error: event.type === 'RunFailed' ? event.payload.error : undefined,
      });
    } catch {
      this.finish({ status: 'abandoned', reason: this.abandonReason ?? 'terminal append failed' });
    }
  }

  private async suspend(): Promise<void> {
    const wakeAts = [...this.blocked.values()].filter((w): w is number => w !== null);
    const wakeAt = wakeAts.length ? new Date(Math.min(...wakeAts)).toISOString() : null;
    if (this.mode === 'replay') {
      this.finish({ status: 'suspended' });
      return;
    }
    const event: NewEvent = {
      type: 'RunSuspended',
      payload: { waitingOn: [...this.blocked.keys()], wakeAt },
    };
    try {
      await this.deps.hooks?.beforeAppend?.({ runId: this.runId, epoch: this.epoch, events: [event] });
      const r = await this.deps.store.suspendRun(this.runId, this.epoch, wakeAt, event);
      this.finish({ status: r });
    } catch (e) {
      this.finish({
        status: 'abandoned',
        reason: e instanceof LeaseLostError ? 'lease lost' : `suspend failed: ${(e as Error).message}`,
      });
    }
  }

  private finish(o: Omit<ExecutionOutcome, 'runId'>): void {
    if (this.finished) return;
    this.finished = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.abort.abort();
    this.resolveOutcome({ runId: this.runId, ...o, replayTerminal: this.replayTerminal });
  }

  private halt(): void {
    this.halted = true;
  }

  private abandon(reason: string): void {
    this.abandonReason ??= reason;
    this.halt();
    this.abort.abort();
    this.schedule();
  }

  private fail(err: Error): typeof HALT {
    this.failRun ??= err;
    this.halt();
    this.schedule();
    return HALT;
  }

  // ---- primitives ----

  /** Database time, advanced by local monotonic elapsed time. Worker wall clocks are never used. */
  dbNow(): number {
    return this.dbBase + (performance.now() - this.perfBase);
  }

  private append(events: NewEvent[], effects?: AppendEffects): Promise<StoredEvent[]> {
    if (this.mode === 'replay') {
      this.fail(new ReplayDivergenceError(events[0]?.stepId ?? '?', `attempted to write ${events[0]?.type}`));
      return Promise.reject(new HaltError());
    }
    const p = this.appendChain.then(async () => {
      if (this.abandonReason) throw new HaltError();
      await this.deps.hooks?.beforeAppend?.({ runId: this.runId, epoch: this.epoch, events });
      const stored = await this.deps.store.appendEvents(this.runId, this.epoch, events, effects);
      for (const e of stored) this.journal.add(e);
      await this.deps.hooks?.afterAppend?.({ runId: this.runId, epoch: this.epoch, events: stored });
      return stored;
    });
    this.appendChain = p.catch(() => {});
    return p.catch((e: unknown) => {
      if (!(e instanceof HaltError)) {
        this.abandon(e instanceof LeaseLostError ? 'lease lost' : `store error: ${(e as Error).message}`);
      }
      throw new HaltError();
    });
  }

  /** Runs a unit of live work, counted as in-flight. Halts turn into never-resolving promises. */
  private async live<T>(fn: () => Promise<T>): Promise<T> {
    if (this.halted) return never();
    this.inFlight++;
    try {
      return await fn();
    } catch (e) {
      if (e instanceof HaltError) return never();
      throw e;
    } finally {
      this.inFlight--;
      this.schedule();
    }
  }

  private async decide<T>(fn: () => Promise<Decision<T>>): Promise<T> {
    const d = await this.live(fn);
    if (d.kind === 'block') return this.block(d.key, d.wakeAt);
    return d.value;
  }

  private block<T>(key: string, wakeAt: number | null): Promise<T> {
    this.blocked.set(key, wakeAt);
    this.schedule();
    return never();
  }

  private check(id: string, kind: StepKind, name: string): StepRecord | undefined | typeof HALT {
    this.visited.add(id);
    const rec = this.journal.get(id);
    if (rec && (rec.kind !== kind || rec.name !== name)) {
      return this.fail(new NonDeterminismError(id, `${rec.kind} "${rec.name}"`, `${kind} "${name}"`));
    }
    return rec;
  }

  private diverge<T>(id: string, detail: string): Promise<T> {
    this.fail(new ReplayDivergenceError(id, detail));
    return never();
  }

  private ev<T extends EventType>(
    type: T,
    stepId: string,
    stepName: string,
    stepKind: StepKind,
    payload: PayloadOf<T>,
    extra?: { source?: 'trusted' | 'untrusted'; taint?: string[] },
  ): NewEvent {
    return { type, stepId, stepName, stepKind, payload, ...extra } as NewEvent;
  }

  private backoff(attempt: number): number {
    const base = this.deps.backoffBaseMs ?? 250;
    return Math.min(base * 2 ** (attempt - 1), 10_000);
  }

  private async signal(key: string): Promise<Signal | null> {
    return this.deps.store.getSignal(this.runId, key);
  }

  // ---- ctx operations (called by Ctx) ----

  _step<T>(id: string, name: string, fn: (s: StepFnContext) => Promise<T>, opts?: StepOptions): Promise<T> {
    if (this.halted) return never();
    const rec = this.check(id, 'step', name);
    if (rec === HALT) return never();
    const c = rec?.completion;
    if (c?.type === 'StepCompleted') return Promise.resolve(c.payload.result as T);
    if (c?.type === 'StepFailed') return Promise.reject(new StepFailedError(id, name, c.payload.error));
    if (this.mode === 'replay') return this.diverge(id, `step "${name}" has no recorded result`);

    return this.live(async () => {
      const t0 = performance.now();
      await this.append([
        this.ev('StepStarted', id, name, 'step', { attempt: (rec?.startedCount ?? 0) + 1 }),
      ]);
      const retries = opts?.retries ?? 0;
      let lastErr: unknown;
      let attempts = 0;
      for (let a = 1; a <= retries + 1; a++) {
        attempts = a;
        let value: unknown;
        let ok = false;
        try {
          value = toJson(await fn({ attempt: a, signal: this.abort.signal }));
          ok = true;
        } catch (e) {
          lastErr = e;
        }
        if (this.abandonReason) throw new HaltError();
        if (ok) {
          await this.append([
            this.ev('StepCompleted', id, name, 'step', {
              result: value,
              durationMs: Math.round(performance.now() - t0),
              attempts,
            }),
          ]);
          return value as T;
        }
        if (a <= retries) await sleep(opts?.backoffMs ?? this.backoff(a), this.abort.signal);
      }
      const error = serializeError(lastErr);
      await this.append([
        this.ev('StepFailed', id, name, 'step', {
          error,
          durationMs: Math.round(performance.now() - t0),
          attempts,
        }),
      ]);
      throw new StepFailedError(id, name, error);
    });
  }

  _llm(id: string, name: string, req: LlmRequest): Promise<LlmResponse> {
    if (this.halted) return never();
    const rec = this.check(id, 'llm', name);
    if (rec === HALT) return never();
    const c = rec?.completion;
    if (c?.type === 'LlmCompleted') return Promise.resolve(c.payload.response as LlmResponse);
    if (c?.type === 'StepFailed') return Promise.reject(new StepFailedError(id, name, c.payload.error));
    if (this.mode === 'replay') return this.diverge(id, `llm "${name}" has no recorded response`);

    return this.live(async () => {
      const t0 = performance.now();
      await this.append([
        this.ev('StepStarted', id, name, 'llm', { attempt: (rec?.startedCount ?? 0) + 1 }),
      ]);
      const providers = this.deps.providers ?? {};
      const providerKey = req.provider ?? this.deps.defaultProvider ?? Object.keys(providers)[0] ?? '';
      const provider = providers[providerKey];
      const ov = this.run.overrides?.llm?.[name];
      const effective: LlmRequest = toJson({
        ...req,
        ...(ov?.model !== undefined ? { model: ov.model } : {}),
        ...(ov?.system !== undefined ? { system: ov.system } : {}),
        ...(ov?.temperature !== undefined ? { temperature: ov.temperature } : {}),
      });
      const maxAttempts = this.deps.llmMaxAttempts ?? 5;
      const attemptErrors: string[] = [];
      let resp: LlmResponse | null = null;
      let lastErr: unknown = provider ? null : new Error(`no LLM provider "${providerKey}"`);
      let attempts = 0;
      for (let a = 1; provider && a <= maxAttempts; a++) {
        attempts = a;
        try {
          resp = await provider.complete(effective, {
            runId: this.runId,
            stepId: id,
            attempt: a,
            signal: this.abort.signal,
          });
          break;
        } catch (e) {
          if (this.abandonReason) throw new HaltError();
          lastErr = e;
          if (e instanceof LlmProviderError && e.retryable && a < maxAttempts) {
            attemptErrors.push(`${e.kind}: ${e.message}`);
            await sleep(e.retryAfterMs ?? this.backoff(a), this.abort.signal);
            continue;
          }
          break;
        }
      }
      if (this.abandonReason) throw new HaltError();
      const latencyMs = Math.round(performance.now() - t0);
      if (!resp) {
        const error = serializeError(lastErr);
        await this.append([this.ev('StepFailed', id, name, 'llm', { error, durationMs: latencyMs, attempts })]);
        throw new StepFailedError(id, name, error);
      }
      const costUsd = resp.usage.costUsd ?? this.deps.pricing?.(providerKey, resp.model, resp.usage) ?? 0;
      const response = toJson({ ...resp, costUsd });
      await this.append([
        this.ev('LlmCompleted', id, name, 'llm', {
          provider: providerKey,
          model: response.model,
          request: effective,
          response,
          usage: response.usage,
          costUsd,
          latencyMs,
          attempts,
          attemptErrors,
        }),
      ]);
      return response;
    });
  }

  _tool<A, R>(id: string, name: string, tool: ToolDefinition<A, R>, args: A): Promise<R> {
    if (this.halted) return never();
    const rec = this.check(id, 'tool', name);
    if (rec === HALT) return never();
    const c = rec?.completion;
    if (c?.type === 'ToolCompleted') return Promise.resolve(c.payload.result as R);
    if (c?.type === 'StepFailed') return Promise.reject(new StepFailedError(id, name, c.payload.error));
    const parsed = tool.schema.safeParse(args);
    if (!parsed.success) {
      // Deterministic given the same args, so it is not journaled.
      return Promise.reject(new ToolArgsError(tool.name, parsed.error.message));
    }
    if (this.mode === 'replay') {
      const pending = rec && [...rec.approvals.values()].some((a) => !a.resolved);
      if (pending) return this.block(id, null);
      return this.diverge(id, `tool "${name}" has no recorded result`);
    }
    return this.decide(() => this.toolLive(id, name, tool as ToolDefinition<unknown, unknown>, parsed.data)) as Promise<R>;
  }

  private async failTool(id: string, name: string, error: SerializedError, t0: number, attempts: number): Promise<never> {
    await this.append([
      this.ev('StepFailed', id, name, 'tool', { error, durationMs: Math.round(performance.now() - t0), attempts }),
    ]);
    throw new StepFailedError(id, name, error);
  }

  private async toolLive(
    id: string,
    name: string,
    tool: ToolDefinition<unknown, unknown>,
    args: unknown,
  ): Promise<Decision<unknown>> {
    const t0 = performance.now();
    const idempotencyKey = `${this.runId}:${id}`;
    const call: ToolCall = {
      runId: this.runId,
      stepId: id,
      stepName: name,
      tool,
      args,
      taint: [...this.journal.taint],
    };
    const cur = () => this.journal.get(id);

    // 1. Policy gate. Non-allow decisions are journaled so they replay identically.
    const policy = cur()?.policy;
    if (!policy) {
      let decision: GuardDecision = { action: 'allow' };
      for (const g of this.deps.toolGuards ?? []) {
        decision = await g(call);
        if (decision.action !== 'allow') break;
      }
      if (decision.action === 'deny') {
        await this.append([
          this.ev('PolicyDecision', id, name, 'tool', { tool: tool.name, decision: 'deny', reason: decision.reason }),
        ]);
        return this.failTool(id, name, serializeError(new ToolDeniedError(tool.name, decision.reason)), t0, 0);
      }
      if (decision.action === 'require_approval') {
        const key = `${id}#policy`;
        await this.append(
          [
            this.ev('PolicyDecision', id, name, 'tool', {
              tool: tool.name,
              decision: 'require_approval',
              reason: decision.reason,
            }),
            this.ev('ApprovalRequested', id, name, 'tool', {
              signalKey: key,
              kind: 'policy',
              reason: decision.reason,
              payload: toJson({ tool: tool.name, args }),
              timeoutAt: null,
            }),
          ],
          { createSignals: [{ key, stepId: id, kind: 'policy', request: toJson({ tool: tool.name, args }), timeoutAt: null }] },
        );
        return blockOn(key, null);
      }
    } else if (policy.payload.decision === 'require_approval') {
      const key = `${id}#policy`;
      const a = cur()?.approvals.get(key);
      let decision = a?.resolved?.payload.decision;
      if (!decision) {
        const sig = await this.signal(key);
        if (!sig || sig.status !== 'resolved' || !sig.decision) return blockOn(key, null);
        await this.append([
          this.ev('ApprovalResolved', id, name, 'tool', {
            signalKey: key,
            decision: sig.decision,
            by: sig.resolvedBy,
            note: sig.note,
          }),
        ]);
        decision = sig.decision;
      }
      if (decision !== 'approve') {
        return this.failTool(id, name, serializeError(new ToolDeniedError(tool.name, 'rejected by approver')), t0, 0);
      }
    }

    // 2. The crash window. An at-most-once tool that started but never recorded a result may or
    //    may not have taken effect. We never guess: a human resolves it.
    const started = cur()?.startedCount ?? 0;
    if (tool.semantics === 'at-most-once' && started > 0) {
      const key = `${id}#unknown${started}`;
      const a = cur()?.approvals.get(key);
      if (!a) {
        const request = toJson({ tool: tool.name, args, idempotencyKey });
        await this.append(
          [
            this.ev('ApprovalRequested', id, name, 'tool', {
              signalKey: key,
              kind: 'outcome_unknown',
              reason: `a worker stopped while at-most-once tool "${tool.name}" was running; check whether it took effect`,
              payload: request,
              timeoutAt: null,
            }),
          ],
          { createSignals: [{ key, stepId: id, kind: 'outcome_unknown', request, timeoutAt: null }] },
        );
        return blockOn(key, null);
      }
      let decision = a.resolved?.payload.decision;
      let result = a.resolved?.payload.result;
      if (!decision) {
        const sig = await this.signal(key);
        if (!sig || sig.status !== 'resolved' || !sig.decision) return blockOn(key, null);
        decision = sig.decision;
        result = toJson(sig.result);
        await this.append([
          this.ev('ApprovalResolved', id, name, 'tool', {
            signalKey: key,
            decision,
            by: sig.resolvedBy,
            note: sig.note,
            result,
          }),
        ]);
      }
      if (decision === 'mark_done') {
        await this.append([
          this.ev(
            'ToolCompleted',
            id,
            name,
            'tool',
            {
              tool: tool.name,
              args: toJson(args),
              result: result ?? null,
              durationMs: Math.round(performance.now() - t0),
              attempts: 0,
              idempotencyKey,
              semantics: tool.semantics,
              resolvedManually: true,
            },
            this.provenance(tool),
          ),
        ]);
        return done(result ?? null);
      }
      if (decision !== 'retry' && decision !== 'approve') {
        return this.failTool(
          id,
          name,
          { name: 'OutcomeUnknownError', message: `resolved as ${decision} after an unknown outcome` },
          t0,
          0,
        );
      }
    }

    // 3. Execute.
    await this.append([this.ev('StepStarted', id, name, 'tool', { attempt: started + 1 })]);
    const retries = tool.semantics === 'idempotent' ? (tool.retries ?? 0) : 0;
    let lastErr: unknown;
    let attempts = 0;
    for (let a = 1; a <= retries + 1; a++) {
      attempts = a;
      const execute = () =>
        tool.run(args, { runId: this.runId, stepId: id, idempotencyKey, attempt: a, signal: this.abort.signal });
      const chain = (this.deps.toolMiddleware ?? []).reduceRight<() => Promise<unknown>>(
        (next, mw) => () => mw(call, next),
        execute,
      );
      let value: unknown;
      let ok = false;
      try {
        value = toJson(await chain());
        ok = true;
      } catch (e) {
        lastErr = e;
      }
      if (this.abandonReason) throw new HaltError();
      if (ok) {
        await this.append([
          this.ev(
            'ToolCompleted',
            id,
            name,
            'tool',
            {
              tool: tool.name,
              args: toJson(args),
              result: value,
              durationMs: Math.round(performance.now() - t0),
              attempts,
              idempotencyKey,
              semantics: tool.semantics,
            },
            this.provenance(tool),
          ),
        ]);
        return done(value);
      }
      if (a <= retries) await sleep(this.backoff(a), this.abort.signal);
    }
    return this.failTool(id, name, serializeError(lastErr), t0, attempts);
  }

  private provenance(tool: ToolDefinition<unknown, unknown>) {
    return tool.untrustedOutput
      ? { source: 'untrusted' as const, taint: [`tool:${tool.name}`] }
      : { source: 'trusted' as const, taint: [] };
  }

  _sleep(id: string, name: string, ms: number): Promise<void> {
    if (this.halted) return never();
    const rec = this.check(id, 'sleep', name);
    if (rec === HALT) return never();
    if (rec?.completion) return Promise.resolve();
    if (this.mode === 'replay') {
      return rec?.timerSet ? this.block(id, null) : this.diverge(id, `sleep "${name}" was not recorded`);
    }
    return this.decide(async () => {
      let wakeAt = rec?.timerSet ? Date.parse(rec.timerSet.payload.wakeAt) : null;
      if (wakeAt === null) {
        wakeAt = this.dbNow() + Math.max(0, ms);
        await this.append([
          this.ev('TimerSet', id, name, 'sleep', { wakeAt: new Date(wakeAt).toISOString(), durationMs: ms }),
        ]);
      }
      const remaining = wakeAt - this.dbNow();
      if (remaining > (this.deps.inlineSleepMaxMs ?? 2000)) return blockOn<void>(id, wakeAt);
      if (remaining > 0) await sleep(remaining, this.abort.signal);
      if (this.halted) throw new HaltError();
      await this.append([this.ev('TimerFired', id, name, 'sleep', {})]);
      return done<void>(undefined);
    });
  }

  _approval<D>(
    id: string,
    name: string,
    payload: unknown,
    opts?: { timeoutMs?: number; reason?: string },
  ): Promise<ApprovalResult<D>> {
    if (this.halted) return never();
    const rec = this.check(id, 'approval', name);
    if (rec === HALT) return never();
    const toResult = (p: PayloadOf<'ApprovalResolved'>): ApprovalResult<D> => ({
      approved: p.decision === 'approve',
      decision: p.decision,
      by: p.by,
      note: p.note,
      data: p.result as D | undefined,
    });
    const c = rec?.completion;
    if (c?.type === 'ApprovalResolved') return Promise.resolve(toResult(c.payload));
    if (this.mode === 'replay') {
      return rec?.approvals.size ? this.block(id, null) : this.diverge(id, `approval "${name}" was not recorded`);
    }
    return this.decide(async () => {
      const requested = this.journal.get(id)?.approvals.get(id)?.requested;
      let timeoutAt: string | null;
      if (!requested) {
        timeoutAt =
          opts?.timeoutMs !== undefined ? new Date(this.dbNow() + opts.timeoutMs).toISOString() : null;
        const request = toJson(payload);
        await this.append(
          [
            this.ev('ApprovalRequested', id, name, 'approval', {
              signalKey: id,
              kind: 'manual',
              reason: opts?.reason ?? name,
              payload: request,
              timeoutAt,
            }),
          ],
          { createSignals: [{ key: id, stepId: id, kind: 'manual', request, timeoutAt }] },
        );
      } else {
        timeoutAt = requested.payload.timeoutAt;
      }
      let sig = await this.signal(id);
      if (sig?.status !== 'resolved' && timeoutAt && this.dbNow() >= Date.parse(timeoutAt)) {
        // Races with a human resolving at the same moment: the conditional update picks one winner.
        await this.deps.store.resolveSignal(this.runId, id, { decision: 'timeout', by: 'system' });
        sig = await this.signal(id);
      }
      if (!sig || sig.status !== 'resolved' || !sig.decision) {
        return blockOn<ApprovalResult<D>>(id, timeoutAt ? Date.parse(timeoutAt) : null);
      }
      const resolved: PayloadOf<'ApprovalResolved'> = {
        signalKey: id,
        decision: sig.decision,
        by: sig.resolvedBy,
        note: sig.note,
        result: toJson(sig.result),
      };
      await this.append([this.ev('ApprovalResolved', id, name, 'approval', resolved)]);
      return done(toResult(resolved));
    });
  }

  _child<O>(id: string, name: string, workflow: string, input: unknown, opts?: { version?: number }): Promise<O> {
    if (this.halted) return never();
    const rec = this.check(id, 'child', name);
    if (rec === HALT) return never();
    const toResult = (p: PayloadOf<'ChildCompleted'>): Promise<O> =>
      p.status === 'completed'
        ? Promise.resolve(p.result as O)
        : Promise.reject(new ChildFailedError(p.childRunId, p.status, p.error));
    const c = rec?.completion;
    if (c?.type === 'ChildCompleted') return toResult(c.payload);
    if (this.mode === 'replay') {
      return rec?.childSpawned ? this.block(id, null) : this.diverge(id, `child "${name}" was not recorded`);
    }
    return this.decide(async () => {
      let childId = this.journal.get(id)?.childSpawned?.payload.childRunId;
      if (!childId) {
        const version = opts?.version ?? this.deps.registry.latestVersion(workflow);
        if (version === undefined) {
          this.fail(new Error(`child workflow "${workflow}" is not registered`));
          throw new HaltError();
        }
        // Deterministic id: a re-executed spawn after a crash finds the same child.
        // ('/' from parallel-branch step ids becomes '.' so run ids stay URL-safe.)
        childId = `${this.runId}:${id.replaceAll('/', '.')}`;
        await this.append(
          [this.ev('ChildSpawned', id, name, 'child', { childRunId: childId, workflow, input: toJson(input) })],
          {
            createRuns: [
              {
                id: childId,
                parentRunId: this.runId,
                rootRunId: this.run.rootRunId,
                workflow,
                workflowVersion: version,
                input: toJson(input),
              },
            ],
          },
        );
      }
      const child = await this.deps.store.getRun(childId);
      if (!child || !isTerminalStatus(child.status)) return blockOn<PayloadOf<'ChildCompleted'>>(id, null);
      const payload: PayloadOf<'ChildCompleted'> = {
        childRunId: childId,
        status: child.status as 'completed' | 'failed' | 'cancelled',
        ...(child.status === 'completed' ? { result: toJson(child.result) } : {}),
        ...(child.error ? { error: child.error } : {}),
      };
      await this.append([this.ev('ChildCompleted', id, name, 'child', payload)]);
      return done(payload);
    }).then(toResult);
  }

  async _parallel<T>(id: string, branches: Array<(ctx: WorkflowContext) => Promise<T>>): Promise<T[]> {
    if (this.halted) return never();
    const settled = await Promise.allSettled(
      branches.map((b, i) => {
        try {
          return b(new Ctx(this, `${id}/${i}:`));
        } catch (e) {
          return Promise.reject(e);
        }
      }),
    );
    const failed = settled.find((s) => s.status === 'rejected');
    if (failed) throw (failed as PromiseRejectedResult).reason;
    return settled.map((s) => (s as PromiseFulfilledResult<T>).value);
  }

  _value<T>(id: string, kind: 'now' | 'random' | 'uuid', produce: () => T): T {
    const rec = this.check(id, 'value', kind);
    if (rec === HALT || this.halted) return produce();
    const c = rec?.completion;
    if (c?.type === 'ValueRecorded') return c.payload.value as T;
    if (this.mode === 'replay') {
      void this.diverge(id, `${kind}() was not recorded`);
      return produce();
    }
    const value = produce();
    // Synchronous API: the write is queued on the ordered append chain, so it commits before any
    // later write (and therefore before any later side effect, which always appends first).
    this.inFlight++;
    this.append([this.ev('ValueRecorded', id, kind, 'value', { kind, value })])
      .catch(() => {})
      .finally(() => {
        this.inFlight--;
        this.schedule();
      });
    return value;
  }
}

/** Implements WorkflowContext. Each scope has its own step counter; parallel branches nest. */
class Ctx implements WorkflowContext {
  private n = 0;
  constructor(
    private readonly ex: RunExecution,
    private readonly prefix: string,
  ) {}

  get runId() {
    return this.ex.runId;
  }
  get rootRunId() {
    return this.ex.run.rootRunId;
  }
  get workflow() {
    return this.ex.run.workflow;
  }

  private next(): string {
    return `${this.prefix}${++this.n}`;
  }

  step<T>(name: string, fn: (s: StepFnContext) => Promise<T>, opts?: StepOptions): Promise<T> {
    return this.ex._step(this.next(), name, fn, opts);
  }
  llm(name: string, req: LlmRequest): Promise<LlmResponse> {
    return this.ex._llm(this.next(), name, req);
  }
  tool<A, R>(tool: ToolDefinition<A, R>, args: A, opts?: { name?: string }): Promise<R> {
    return this.ex._tool(this.next(), opts?.name ?? tool.name, tool, args);
  }
  sleep(name: string, ms: number): Promise<void> {
    return this.ex._sleep(this.next(), name, ms);
  }
  waitForApproval<D = unknown>(
    name: string,
    payload: unknown,
    opts?: { timeoutMs?: number; reason?: string },
  ): Promise<ApprovalResult<D>> {
    return this.ex._approval<D>(this.next(), name, payload, opts);
  }
  child<O = unknown>(name: string, workflow: string, input: unknown, opts?: { version?: number }): Promise<O> {
    return this.ex._child<O>(this.next(), name, workflow, input, opts);
  }
  parallel<T>(branches: Array<(ctx: WorkflowContext) => Promise<T>>): Promise<T[]> {
    return this.ex._parallel(this.next(), branches);
  }
  now(): Date {
    return new Date(this.ex._value(this.next(), 'now', () => new Date(this.ex.dbNow()).toISOString()));
  }
  random(): number {
    return this.ex._value(this.next(), 'random', () => Math.random());
  }
  uuid(): string {
    return this.ex._value(this.next(), 'uuid', () => randomUUID());
  }
}

/** Convenience: run one claimed run to its next stopping point. */
export function executeRun(deps: ExecutorDeps, claim: Claim): RunExecution {
  const ex = new RunExecution(deps, claim);
  void ex.start();
  return ex;
}
