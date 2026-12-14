import { describe, expect, it } from 'vitest';
import { storeContract } from '../../core/test/store-contract.ts';
import { freshStore } from './helpers.ts';

storeContract(
  'PgStore',
  async () => {
    const { store, cleanup } = await freshStore();
    return {
      store,
      advance: (ms) => new Promise((r) => setTimeout(r, ms)),
      cleanup,
    };
  },
  300,
);

describe('PgStore specifics', () => {
  it('jsonb round-trips arrays, nulls and nested objects unchanged', async () => {
    const { store, cleanup } = await freshStore();
    try {
      await store.createRun({ id: 'r', workflow: 'w', workflowVersion: 1, input: ['a', { b: [1, null] }] });
      const c = (await store.claimRun('w1', 10_000))!;
      await store.appendEvents('r', c.run.leaseEpoch, [
        { type: 'RunCompleted', payload: { result: [1, 'two', { three: [3] }] } },
      ]);
      const r = (await store.getRun('r'))!;
      expect(r.input).toEqual(['a', { b: [1, null] }]);
      expect(r.result).toEqual([1, 'two', { three: [3] }]);
    } finally {
      await cleanup();
    }
  });

  it('the projection equals a fold of the event log', async () => {
    const { store, cleanup } = await freshStore();
    try {
      const { project, newRunRecord } = await import('@ratchet/core');
      await store.createRun({ id: 'r', workflow: 'w', workflowVersion: 1, input: null });
      const c = (await store.claimRun('w1', 10_000))!;
      for (let i = 0; i < 5; i++) {
        await store.appendEvents('r', c.run.leaseEpoch, [
          {
            type: 'LlmCompleted',
            stepId: `${i}`,
            stepName: 'x',
            stepKind: 'llm',
            payload: {
              provider: 'p', model: 'm', request: {}, response: {},
              usage: { inputTokens: 7, outputTokens: 3 }, costUsd: 0.25, latencyMs: 1, attempts: 1, attemptErrors: [],
            },
          },
        ]);
      }
      const events = await store.loadEvents('r');
      const row = (await store.getRun('r'))!;
      const folded = project(newRunRecord({ id: 'r', workflow: 'w', workflowVersion: 1, input: null }, row.createdAt), events, row.updatedAt);
      expect(row.costUsd).toBeCloseTo(folded.costUsd);
      expect(row.inputTokens).toBe(folded.inputTokens);
      expect(row.llmCalls).toBe(folded.llmCalls);
      expect(row.nextSeq).toBe(folded.nextSeq);
    } finally {
      await cleanup();
    }
  });
});
