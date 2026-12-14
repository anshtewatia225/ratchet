import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryStore, Registry, RunExecution, replayRecordedRun, type RecordedRun } from '@ratchet/core';
import { MockProvider, pricing } from '@ratchet/llm';
import { research, researchScenarios, researchWorkflows, subagent } from '../src/index.ts';

function env(faults = {}) {
  const store = new MemoryStore();
  const registry = new Registry().register(...researchWorkflows);
  const mock = new MockProvider({ scenarios: researchScenarios, faults, seed: 7 });
  const deps = { store, registry, providers: { mock: mock }, pricing, backoffBaseMs: 0 };
  const drain = async () => {
    for (let i = 0; i < 100; i++) {
      const c = await store.claimRun('w', 30_000);
      if (!c) return;
      await new RunExecution(deps, c).start();
    }
  };
  return { store, registry, mock, drain };
}

describe('research example', () => {
  it('fans out to 3 sub-agents, waits for approval, publishes once', async () => {
    const { store, drain } = env();
    await store.createRun({ id: 'r', workflow: 'research', workflowVersion: 1, input: { question: 'How do durable workflows work?' } });
    await drain();
    const [sig] = await store.listSignals({ status: 'pending' });
    expect(sig?.kind).toBe('manual');
    await store.resolveSignal('r', sig!.key, { decision: 'approve', by: 'me' });
    await drain();
    const run = (await store.getRun('r'))!;
    expect(run.status).toBe('completed');
    expect(run.result).toMatchObject({ published: true, topics: 3 });
    const tree = await store.listRuns({ rootRunId: 'r' });
    expect(tree.length).toBe(4);
    expect(tree.every((t) => t.status === 'completed')).toBe(true);
  });

  it('survives provider faults (retries) and malformed tool JSON (fed back to the model)', async () => {
    const { store, drain } = env({ rateLimit: 0.2, serverError: 0.1, malformedToolJson: 0.5 });
    await store.createRun({ id: 'r', workflow: 'research', workflowVersion: 1, input: { question: 'q', autoApprove: true } });
    await drain();
    expect((await store.getRun('r'))!.status).toBe('completed');
  });

  it('recorded fixtures replay against the current code', async () => {
    const dir = path.join(import.meta.dirname, '..', 'fixtures');
    const registry = new Registry().register(research, subagent);
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const rec = JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as RecordedRun;
      const report = await replayRecordedRun(registry, rec);
      expect(report, f).toMatchObject({ ok: true });
    }
  });
});
