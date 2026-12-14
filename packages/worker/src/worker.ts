// A worker process: claims runs, executes them, heartbeats their leases.
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  RunExecution,
  type Claim,
  type ExecutionOutcome,
  type ExecutorDeps,
  type Store,
} from '@ratchet/core';

export interface WorkerOptions {
  store: Store;
  executor: Omit<ExecutorDeps, 'store'>;
  id?: string;
  /** Max runs executing at once in this process. Default 8. */
  concurrency?: number;
  /** Lease duration. Default 15s. */
  leaseMs?: number;
  /** Heartbeat interval. Default leaseMs / 3. */
  heartbeatMs?: number;
  /** Poll interval when idle (NOTIFY wakes us sooner). Default 1000. */
  pollMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  onOutcome?: (o: ExecutionOutcome) => void;
}

interface Active {
  exec: RunExecution;
  claim: Claim;
}

export class Worker {
  readonly id: string;
  private readonly active = new Map<string, Active>();
  private running = false;
  private wakeResolve: (() => void) | null = null;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private unsubscribe: (() => Promise<void>) | undefined;
  private loopDone: Promise<void> | undefined;
  private readonly leaseMs: number;
  private readonly log: NonNullable<WorkerOptions['log']>;

  constructor(private readonly opts: WorkerOptions) {
    this.id = opts.id ?? `w-${os.hostname()}-${process.pid}-${randomUUID().slice(0, 4)}`;
    this.leaseMs = opts.leaseMs ?? 15_000;
    this.log = opts.log ?? (() => {});
  }

  get activeCount(): number {
    return this.active.size;
  }

  async start(): Promise<void> {
    this.running = true;
    await this.opts.store.registerWorker({ id: this.id, pid: process.pid, host: os.hostname() });
    try {
      this.unsubscribe = await this.opts.store.subscribe((n) => {
        if (n.kind === 'wake') this.wake();
      });
    } catch (e) {
      this.log('subscribe failed; polling only', { error: (e as Error).message });
    }
    const hbMs = this.opts.heartbeatMs ?? Math.floor(this.leaseMs / 3);
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), hbMs);
    this.loopDone = this.loop();
    this.log('worker started', { id: this.id, leaseMs: this.leaseMs, concurrency: this.opts.concurrency ?? 8 });
  }

  /** Graceful stop: stop claiming, let in-flight ops finish, give leases back. */
  async stop(timeoutMs = 10_000): Promise<void> {
    this.running = false;
    this.wake();
    await this.loopDone;
    for (const { exec } of this.active.values()) exec.release();
    const all = Promise.all([...this.active.values()].map((a) => a.exec.outcome));
    await Promise.race([all, new Promise((r) => setTimeout(r, timeoutMs))]);
    clearInterval(this.heartbeatTimer);
    await this.unsubscribe?.();
    await this.opts.store.removeWorker(this.id).catch(() => {});
    this.log('worker stopped', { id: this.id });
  }

  private wake(): void {
    this.wakeResolve?.();
    this.wakeResolve = null;
  }

  private async loop(): Promise<void> {
    const concurrency = this.opts.concurrency ?? 8;
    while (this.running) {
      try {
        while (this.running && this.active.size < concurrency) {
          const claim = await this.opts.store.claimRun(this.id, this.leaseMs);
          if (!claim) break;
          this.launch(claim);
        }
      } catch (e) {
        this.log('claim failed', { error: (e as Error).message });
      }
      if (!this.running) break;
      await new Promise<void>((resolve) => {
        this.wakeResolve = resolve;
        setTimeout(resolve, this.opts.pollMs ?? 1000);
      });
    }
  }

  private launch(claim: Claim): void {
    const runId = claim.run.id;
    // We may re-claim a run whose lease we lost (e.g. a long pause). The old execution is stale.
    this.active.get(runId)?.exec.leaseLost();
    const exec = new RunExecution({ ...this.opts.executor, store: this.opts.store }, claim);
    this.active.set(runId, { exec, claim });
    this.log('claimed', { runId, workflow: claim.run.workflow, epoch: claim.run.leaseEpoch });
    void exec.start().then((outcome) => {
      if (this.active.get(runId)?.exec === exec) this.active.delete(runId);
      this.log('execution ended', { runId, epoch: claim.run.leaseEpoch, status: outcome.status, reason: outcome.reason });
      this.opts.onOutcome?.(outcome);
      this.wake();
    });
  }

  private async heartbeat(): Promise<void> {
    const store = this.opts.store;
    await Promise.all(
      [...this.active.values()].map(async ({ exec, claim }) => {
        try {
          const hb = await store.heartbeat(claim.run.id, claim.run.leaseEpoch, this.leaseMs);
          if (!hb.ok) {
            this.log('lease lost', { runId: claim.run.id, epoch: claim.run.leaseEpoch });
            exec.leaseLost();
          } else if (hb.cancelRequested) {
            exec.requestCancel();
          }
        } catch {
          // DB unreachable: the lease may lapse; writes will then be fenced off.
        }
      }),
    );
    await store.workerHeartbeat(this.id, this.active.size).catch(() => {});
  }
}
