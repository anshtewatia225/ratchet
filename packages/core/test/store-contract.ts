// Shared contract suite: every Store implementation must pass these.
import { describe, expect, it } from 'vitest';
import { LeaseLostError, type NewEvent, type Store } from '../src/index.ts';

export interface ContractEnv {
  store: Store;
  /** Moves time forward (fake clock for MemoryStore, real sleep for Postgres). */
  advance(ms: number): Promise<void>;
  cleanup(): Promise<void>;
}

const started: NewEvent = { type: 'RunStarted', payload: { workflow: 'w', version: 1, input: null } };
const stepEv = (id: string): NewEvent => ({
  type: 'StepCompleted',
  stepId: id,
  stepName: `s${id}`,
  stepKind: 'step',
  payload: { result: id, durationMs: 1, attempts: 1 },
});

export function storeContract(name: string, makeEnv: () => Promise<ContractEnv>, leaseMs = 300) {
  describe(`Store contract: ${name}`, () => {
    const withEnv = (fn: (env: ContractEnv) => Promise<void>) => async () => {
      const env = await makeEnv();
      try {
        await fn(env);
      } finally {
        await env.cleanup();
      }
    };

    it(
      'createRun is idempotent on id',
      withEnv(async ({ store }) => {
        const a = await store.createRun({ id: 'r1', workflow: 'w', workflowVersion: 1, input: { x: 1 } });
        const b = await store.createRun({ id: 'r1', workflow: 'other', workflowVersion: 2, input: null });
        expect(a.status).toBe('queued');
        expect(b.workflow).toBe('w');
        expect(b.rootRunId).toBe('r1');
      }),
    );

    it(
      'claim leases a run and bumps the epoch; a leased run is not claimable',
      withEnv(async ({ store }) => {
        await store.createRun({ id: 'r1', workflow: 'w', workflowVersion: 1, input: null });
        const c = await store.claimRun('w1', 10_000);
        expect(c?.run.status).toBe('running');
        expect(c?.run.leaseEpoch).toBe(1);
        expect(c?.run.leaseOwner).toBe('w1');
        expect(typeof c?.dbNow).toBe('string');
        expect(await store.claimRun('w2', 10_000)).toBeNull();
      }),
    );

    it(
      'append assigns contiguous seqs; stale epoch is rejected (fencing)',
      withEnv(async ({ store, advance }) => {
        await store.createRun({ id: 'r1', workflow: 'w', workflowVersion: 1, input: null });
        const c1 = (await store.claimRun('w1', leaseMs))!;
        const s = await store.appendEvents('r1', c1.run.leaseEpoch, [started, stepEv('1')]);
        expect(s.map((e) => e.seq)).toEqual([0, 1]);
        await advance(leaseMs + 200);
        const c2 = (await store.claimRun('w2', 10_000))!;
        expect(c2.run.id).toBe('r1');
        expect(c2.run.leaseEpoch).toBe(2);
        await expect(store.appendEvents('r1', c1.run.leaseEpoch, [stepEv('2')])).rejects.toBeInstanceOf(
          LeaseLostError,
        );
        const s2 = await store.appendEvents('r1', c2.run.leaseEpoch, [stepEv('2')]);
        expect(s2[0]!.seq).toBe(2);
        expect(s2[0]!.leaseEpoch).toBe(2);
        const all = await store.loadEvents('r1');
        expect(all.map((e) => e.seq)).toEqual([0, 1, 2]);
        expect((await store.loadEvents('r1', 0)).length).toBe(2);
      }),
    );

    it(
      'heartbeat extends a live lease and reports a lost one',
      withEnv(async ({ store, advance }) => {
        await store.createRun({ id: 'r1', workflow: 'w', workflowVersion: 1, input: null });
        const c1 = (await store.claimRun('w1', leaseMs))!;
        expect((await store.heartbeat('r1', c1.run.leaseEpoch, 10_000)).ok).toBe(true);
        await advance(leaseMs + 200);
        expect(await store.claimRun('w2', 10_000)).toBeNull(); // extended, not expired
        await store.requestCancel('r1');
        const hb = await store.heartbeat('r1', c1.run.leaseEpoch, 10_000);
        expect(hb).toEqual({ ok: true, cancelRequested: true });
        expect((await store.heartbeat('r1', 99, 10_000)).ok).toBe(false);
      }),
    );

    it(
      'suspend parks the run, rejects later writes, and wakes on wake_at',
      withEnv(async ({ store, advance }) => {
        await store.createRun({ id: 'r1', workflow: 'w', workflowVersion: 1, input: null });
        const c = (await store.claimRun('w1', 10_000))!;
        const wakeAt = new Date(Date.parse(c.dbNow) + leaseMs).toISOString();
        const r = await store.suspendRun('r1', c.run.leaseEpoch, wakeAt, {
          type: 'RunSuspended',
          payload: { waitingOn: ['1'], wakeAt },
        });
        expect(r).toBe('suspended');
        expect((await store.getRun('r1'))!.status).toBe('suspended');
        await expect(store.appendEvents('r1', c.run.leaseEpoch, [stepEv('1')])).rejects.toBeInstanceOf(
          LeaseLostError,
        );
        expect(await store.claimRun('w1', 10_000)).toBeNull();
        await advance(leaseMs + 200);
        const c2 = await store.claimRun('w1', 10_000);
        expect(c2?.run.leaseEpoch).toBe(2);
      }),
    );

    it(
      'a wake that arrives while the run executes re-queues it on suspend (no lost wakeup)',
      withEnv(async ({ store }) => {
        await store.createRun({ id: 'r1', workflow: 'w', workflowVersion: 1, input: null });
        const c = (await store.claimRun('w1', 10_000))!;
        await store.wakeRun('r1');
        const r = await store.suspendRun('r1', c.run.leaseEpoch, null, {
          type: 'RunSuspended',
          payload: { waitingOn: ['1'], wakeAt: null },
        });
        expect(r).toBe('requeued');
        expect((await store.getRun('r1'))!.status).toBe('queued');
      }),
    );

    it(
      'terminal events project status/result, release the lease and wake the parent',
      withEnv(async ({ store }) => {
        await store.createRun({ id: 'p', workflow: 'w', workflowVersion: 1, input: null });
        const cp = (await store.claimRun('w1', 10_000))!;
        await store.appendEvents('p', cp.run.leaseEpoch, [started], {
          createRuns: [{ id: 'p:1', parentRunId: 'p', rootRunId: 'p', workflow: 'w', workflowVersion: 1, input: 1 }],
        });
        await store.appendEvents('p', cp.run.leaseEpoch, [started], {
          createRuns: [{ id: 'p:1', parentRunId: 'p', rootRunId: 'p', workflow: 'w', workflowVersion: 1, input: 2 }],
        });
        expect((await store.listRuns({ parentRunId: 'p' })).length).toBe(1);
        await store.suspendRun('p', cp.run.leaseEpoch, null, {
          type: 'RunSuspended',
          payload: { waitingOn: ['1'], wakeAt: null },
        });
        const cc = (await store.claimRun('w1', 10_000))!;
        expect(cc.run.id).toBe('p:1');
        expect(cc.run.input).toBe(1);
        await store.appendEvents('p:1', cc.run.leaseEpoch, [
          { type: 'LlmCompleted', stepId: '1', stepName: 'x', stepKind: 'llm', payload: {
            provider: 'm', model: 'm', request: {}, response: {}, usage: { inputTokens: 10, outputTokens: 5 },
            costUsd: 0.5, latencyMs: 1, attempts: 1, attemptErrors: [] } },
          { type: 'RunCompleted', payload: { result: { ok: true } } },
        ]);
        const child = (await store.getRun('p:1'))!;
        expect(child.status).toBe('completed');
        expect(child.result).toEqual({ ok: true });
        expect(child.leaseOwner).toBeNull();
        expect(child.costUsd).toBeCloseTo(0.5);
        expect(child.inputTokens).toBe(10);
        expect(child.nextSeq).toBe(2);
        expect((await store.getRun('p'))!.status).toBe('queued');
      }),
    );

    it(
      'signals: first resolution wins and wakes the run',
      withEnv(async ({ store }) => {
        await store.createRun({ id: 'r1', workflow: 'w', workflowVersion: 1, input: null });
        const c = (await store.claimRun('w1', 10_000))!;
        await store.appendEvents('r1', c.run.leaseEpoch, [started], {
          createSignals: [{ key: '1', stepId: '1', kind: 'manual', request: { q: 1 }, timeoutAt: null }],
        });
        await store.suspendRun('r1', c.run.leaseEpoch, null, {
          type: 'RunSuspended',
          payload: { waitingOn: ['1'], wakeAt: null },
        });
        expect((await store.listSignals({ status: 'pending' })).length).toBe(1);
        const results = await Promise.all([
          store.resolveSignal('r1', '1', { decision: 'approve', by: 'alice' }),
          store.resolveSignal('r1', '1', { decision: 'timeout', by: 'system' }),
        ]);
        expect(results.filter((r) => r === 'resolved').length).toBe(1);
        expect(results.filter((r) => r === 'already_resolved').length).toBe(1);
        expect(await store.resolveSignal('r1', 'nope', { decision: 'approve' })).toBe('not_found');
        const sig = (await store.getSignal('r1', '1'))!;
        expect(sig.status).toBe('resolved');
        expect((await store.getRun('r1'))!.status).toBe('queued');
      }),
    );

    it(
      'concurrent claims never hand the same run to two workers',
      withEnv(async ({ store }) => {
        for (let i = 0; i < 8; i++) {
          await store.createRun({ id: `r${i}`, workflow: 'w', workflowVersion: 1, input: null });
        }
        const claims = await Promise.all(
          Array.from({ length: 16 }, (_, i) => store.claimRun(`w${i}`, 10_000)),
        );
        const ids = claims.filter((c) => c !== null).map((c) => c!.run.id);
        expect(ids.length).toBe(8);
        expect(new Set(ids).size).toBe(8);
      }),
    );

    it(
      'cancel on a terminal run is a no-op; release re-queues',
      withEnv(async ({ store }) => {
        await store.createRun({ id: 'r1', workflow: 'w', workflowVersion: 1, input: null });
        const c = (await store.claimRun('w1', 10_000))!;
        await store.releaseRun('r1', c.run.leaseEpoch);
        expect((await store.getRun('r1'))!.status).toBe('queued');
        const c2 = (await store.claimRun('w1', 10_000))!;
        await store.appendEvents('r1', c2.run.leaseEpoch, [{ type: 'RunCompleted', payload: { result: 1 } }]);
        expect(await store.requestCancel('r1')).toBe(false);
      }),
    );

    it(
      'workers register, heartbeat and list',
      withEnv(async ({ store }) => {
        await store.registerWorker({ id: 'w1', pid: 123, host: 'h' });
        await store.workerHeartbeat('w1', 3);
        const ws = await store.listWorkers();
        expect(ws.length).toBe(1);
        expect(ws[0]!.activeRuns).toBe(3);
        expect(ws[0]!.pid).toBe(123);
        await store.removeWorker('w1');
        expect(await store.getWorker('w1')).toBeNull();
      }),
    );

    it(
      'emits change notifications',
      withEnv(async ({ store }) => {
        const seen: string[] = [];
        const unsub = await store.subscribe((n) => seen.push(n.kind));
        await store.createRun({ id: 'r1', workflow: 'w', workflowVersion: 1, input: null });
        const c = (await store.claimRun('w1', 10_000))!;
        await store.appendEvents('r1', c.run.leaseEpoch, [started]);
        for (let i = 0; i < 50 && !seen.includes('run'); i++) await new Promise((r) => setTimeout(r, 20));
        await unsub();
        expect(seen).toContain('run');
      }),
    );
  });
}
