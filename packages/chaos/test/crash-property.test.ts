// Property: for ANY generated workflow and ANY set of crash points, crashing at those write
// boundaries and resuming produces the same result as a run with no crashes, never completes a
// step twice, never applies an at-most-once effect twice, and keeps the log contiguous.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RunExecution, isTerminalStatus } from '@ratchet/core';
import { driveToCompletion, memoryWorld, oracle, resolveForChaos } from '../src/driver.ts';
import { generateSpec } from '../src/spec.ts';

class Crash extends Error {}

const COMPLETIONS = new Set(['StepCompleted', 'LlmCompleted', 'ToolCompleted', 'TimerFired', 'ChildCompleted', 'ValueRecorded']);

describe('crash at any write boundary, resume, same result', () => {
  it('holds for random workflows and random crash points', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.array(fc.record({ at: fc.integer({ min: 1, max: 60 }), after: fc.boolean() }), { minLength: 1, maxLength: 4 }),
        async (seed, crashes) => {
          const ops = generateSpec(seed, { maxDepth: 2, minOps: 3, maxOps: 8 });
          const input = { id: `run-${seed}`, ops, seed: `s${seed}` };
          const expected = (await oracle([input])).get(input.id)!;

          // Crash the process (abandon the execution) at the chosen write numbers, before or
          // after the write commits.
          let writes = 0;
          const plan = new Map(crashes.map((c) => [c.at, c.after]));
          const w = memoryWorld({
            hooks: {
              beforeAppend: () => {
                writes++;
                if (plan.get(writes) === false) throw new Crash();
              },
              afterAppend: () => {
                if (plan.get(writes) === true) throw new Crash();
              },
            },
          });
          await w.store.createRun({ id: input.id, workflow: 'chaos', workflowVersion: 1, input: { ops, seed: input.seed } });
          // Faulty phase: every crash abandons the execution; time moves past the lease.
          for (let round = 0; round < 200; round++) {
            for (;;) {
              const c = await w.store.claimRun('w', 5_000);
              if (!c) break;
              await new RunExecution(w.deps, c).start();
            }
            for (const s of await w.store.listSignals({ status: 'pending' })) await resolveForChaos(w.store, w.effects, s);
            if ((await w.store.listRuns()).every((r) => isTerminalStatus(r.status))) break;
            w.advance(10_000);
          }
          await driveToCompletion(w, { deps: { ...w.deps, hooks: undefined } });

          const root = (await w.store.getRun(input.id))!;
          expect(root.status).toBe(expected.status);
          expect(root.result).toEqual(expected.result);
          const tree = await w.store.listRuns({ rootRunId: input.id });
          expect(tree.length).toBe(expected.treeSize);

          for (const r of tree) {
            const events = await w.store.loadEvents(r.id);
            expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
            const seen = new Set<string>();
            for (const e of events) {
              if (!COMPLETIONS.has(e.type)) continue;
              const k = `${e.stepId}`;
              expect(seen.has(k), `${r.id} step ${k} completed twice`).toBe(false);
              seen.add(k);
            }
            for (let i = 1; i < events.length; i++) expect(events[i]!.leaseEpoch).toBeGreaterThanOrEqual(events[i - 1]!.leaseEpoch);
          }
          for (const [, e] of w.effects.effects) if (e.sem === 'at-most-once') expect(e.attempts).toBeLessThanOrEqual(1);
        },
      ),
      { numRuns: 60, seed: 20261215 },
    );
  }, 300_000);
});
