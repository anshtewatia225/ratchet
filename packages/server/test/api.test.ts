import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore, Registry, RunExecution, defineWorkflow, type StoredEvent } from '@ratchet/core';
import { buildServer } from '../src/server.ts';

const wf = defineWorkflow('greet', 1, async (ctx, input: { name: string }) => {
  const g = await ctx.step('compose', async () => `hello ${input.name}`);
  const a = await ctx.waitForApproval('send?', { g });
  return a.approved ? g : 'withheld';
});

async function env() {
  const store = new MemoryStore();
  const registry = new Registry().register(wf);
  const app = await buildServer({ store, registry, dev: true });
  const drain = async () => {
    for (;;) {
      const c = await store.claimRun('w', 30_000);
      if (!c) return;
      await new RunExecution({ store, registry }, c).start();
    }
  };
  return { store, registry, app, drain };
}

let closeApp: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await closeApp?.();
  closeApp = undefined;
});

describe('API', () => {
  it('starts a run, lists it, resolves its approval, and returns the result', async () => {
    const { app, drain } = await env();
    closeApp = () => app.close();
    const created = await app.inject({ method: 'POST', url: '/api/runs', payload: { workflow: 'greet', input: { name: 'ada' }, id: 'r1' } });
    expect(created.statusCode).toBe(201);
    expect(created.json().status).toBe('queued');

    await drain();
    const approvals = (await app.inject({ url: '/api/approvals' })).json();
    expect(approvals).toHaveLength(1);
    const key = encodeURIComponent(approvals[0].key);
    const res = await app.inject({ method: 'POST', url: `/api/runs/r1/signals/${key}`, payload: { decision: 'approve', by: 'test' } });
    expect(res.json()).toEqual({ ok: true });
    const again = await app.inject({ method: 'POST', url: `/api/runs/r1/signals/${key}`, payload: { decision: 'reject' } });
    expect(again.statusCode).toBe(409);

    await drain();
    const run = (await app.inject({ url: '/api/runs/r1' })).json();
    expect(run.status).toBe('completed');
    expect(run.result).toBe('hello ada');
    expect((await app.inject({ url: '/api/runs' })).json()).toHaveLength(1);
    expect((await app.inject({ url: '/api/runs/r1/tree' })).json()).toHaveLength(1);
    const events = (await app.inject({ url: '/api/runs/r1/events?after=2' })).json() as StoredEvent[];
    expect(events[0]!.seq).toBe(3);
    const stats = (await app.inject({ url: '/api/stats' })).json();
    expect(stats.byStatus.completed).toBe(1);
  });

  it('validates input', async () => {
    const { app } = await env();
    closeApp = () => app.close();
    expect((await app.inject({ method: 'POST', url: '/api/runs', payload: { workflow: '' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/runs', payload: { workflow: 'nope' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/runs/x/fork', payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/runs/x/signals/1', payload: { decision: 'maybe' } })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/runs/missing' })).statusCode).toBe(404);
  });

  it('forks a run from a step', async () => {
    const { app, drain, store } = await env();
    closeApp = () => app.close();
    await app.inject({ method: 'POST', url: '/api/runs', payload: { workflow: 'greet', input: { name: 'bo' }, id: 'r1' } });
    await drain();
    await store.resolveSignal('r1', '2', { decision: 'reject' });
    await drain();
    const fork = await app.inject({ method: 'POST', url: '/api/runs/r1/fork', payload: { fromStepId: '2' } });
    expect(fork.statusCode).toBe(201);
    expect(fork.json().forkedFromRunId).toBe('r1');
  });

  it('SSE run stream delivers events in order and resumes from Last-Event-ID', async () => {
    const { app, drain } = await env();
    await app.inject({ method: 'POST', url: '/api/runs', payload: { workflow: 'greet', input: { name: 'cy' }, id: 'r1' } });
    await drain(); // RunStarted, StepStarted, StepCompleted, ApprovalRequested, RunSuspended
    await app.listen({ port: 0, host: '127.0.0.1' });
    closeApp = () => app.close();
    const port = (app.server.address() as AddressInfo).port;

    const read = (headers: Record<string, string>, want: number) =>
      new Promise<number[]>((resolve, reject) => {
        const seqs: number[] = [];
        const req = http.get({ port, path: '/api/runs/r1/events/stream', headers }, (res) => {
          let buf = '';
          res.on('data', (chunk: Buffer) => {
            buf += chunk.toString();
            for (const m of buf.matchAll(/^id: (\d+)$/gm)) {
              const n = Number(m[1]);
              if (!seqs.includes(n)) seqs.push(n);
            }
            if (seqs.length >= want) {
              req.destroy();
              resolve(seqs);
            }
          });
        });
        req.on('error', (e) => (e.message.includes('aborted') || e.message.includes('socket hang up') ? undefined : reject(e)));
      });

    expect(await read({}, 5)).toEqual([0, 1, 2, 3, 4]);
    expect(await read({ 'last-event-id': '2' }, 2)).toEqual([3, 4]);
  });
});
