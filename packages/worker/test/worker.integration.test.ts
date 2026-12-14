// Real processes, real Postgres. These are the two failure modes the runtime exists for:
//  1. a worker is killed mid-run: another worker resumes it without redoing completed steps
//  2. a worker freezes past its lease (zombie): another takes over and the zombie's writes are fenced off
import { afterEach, describe, expect, it } from 'vitest';
import type { PgStore } from '@ratchet/store-pg';
import { freshStore } from '../../store-pg/test/helpers.ts';
import { spawnWorker, type WorkerProcess } from '../src/spawn.ts';
import type { Op } from '@ratchet/chaos';

const procs: WorkerProcess[] = [];
afterEach(async () => {
  for (const p of procs.splice(0)) p.kill();
});

const steps = (n: number): Op[] =>
  Array.from({ length: n }, (_, i) => (i % 2 ? { t: 'llm', v: i } : { t: 'step', v: i }) as Op);

async function waitTerminal(store: PgStore, runId: string, timeoutMs = 45_000) {
  const t0 = Date.now();
  for (;;) {
    const r = await store.getRun(runId);
    if (r && ['completed', 'failed', 'cancelled'].includes(r.status)) return r;
    if (Date.now() - t0 > timeoutMs) throw new Error(`run ${runId} still ${r?.status}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

const base = { LEASE_MS: 1500, HEARTBEAT_MS: 300, POLL_MS: 200, LOG: 'pretty', MOCK_LATENCY_MS: '150-200' };

describe('worker processes', () => {
  it('a killed worker\'s run is resumed by another worker without repeating completed steps', async () => {
    const { store, url, cleanup } = await freshStore();
    try {
      const a = spawnWorker({ id: 'A', databaseUrl: url, env: base });
      procs.push(a);
      await a.waitFor(/worker started/);
      await store.createRun({ id: 'r', workflow: 'chaos', workflowVersion: 1, input: { ops: steps(12), seed: 's' } });
      await a.waitFor(/claimed .*runId=r/);
      // Let it make progress, then kill -9.
      for (let i = 0; i < 100 && ((await store.getRun('r'))!.nextSeq < 8); i++) await new Promise((r) => setTimeout(r, 50));
      a.kill();
      await a.exited;
      const doneBefore = (await store.loadEvents('r')).filter((e) => e.type === 'StepCompleted' || e.type === 'LlmCompleted').length;
      expect(doneBefore).toBeGreaterThan(0);

      const b = spawnWorker({ id: 'B', databaseUrl: url, env: base });
      procs.push(b);
      const run = await waitTerminal(store, 'r');
      expect(run.status).toBe('completed');
      expect(run.leaseEpoch).toBe(2);

      const events = await store.loadEvents('r');
      const completions = events.filter((e) => e.type === 'StepCompleted' || e.type === 'LlmCompleted');
      expect(completions.length).toBe(12);
      expect(new Set(completions.map((e) => e.stepId)).size).toBe(12); // nothing completed twice
      expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
    } finally {
      await cleanup();
    }
  });

  it('a frozen (zombie) worker cannot write after its lease was taken over', async () => {
    const { store, url, cleanup } = await freshStore();
    try {
      const z = spawnWorker({
        id: 'Z',
        databaseUrl: url,
        env: { ...base, RATCHET_FAULT_PAUSE_AT_WRITE: 5, RATCHET_FAULT_PAUSE_MS: 5000 },
      });
      procs.push(z);
      await z.waitFor(/worker started/);
      await store.createRun({ id: 'r', workflow: 'chaos', workflowVersion: 1, input: { ops: steps(6), seed: 's' } });
      await z.waitFor(/claimed .*runId=r/);
      // Z freezes before its 5th write. Start B, which takes over once the lease lapses.
      const b = spawnWorker({ id: 'B', databaseUrl: url, env: base });
      procs.push(b);
      const run = await waitTerminal(store, 'r');
      expect(run.status).toBe('completed');
      // Z wakes up, tries to write with epoch 1, and is fenced off.
      await z.waitFor(/execution ended .*runId=r .*status=abandoned reason=lease lost/, 20_000);

      const events = await store.loadEvents('r');
      const epochs = events.map((e) => e.leaseEpoch);
      expect(epochs.slice(0, 4).every((e) => e === 1)).toBe(true);
      expect(epochs.slice(4).every((e) => e === 2)).toBe(true);
      const completions = events.filter((e) => e.type === 'StepCompleted' || e.type === 'LlmCompleted');
      expect(new Set(completions.map((e) => e.stepId)).size).toBe(completions.length);
      expect(events.filter((e) => e.type === 'RunCompleted').length).toBe(1);
    } finally {
      await cleanup();
    }
  });
});
