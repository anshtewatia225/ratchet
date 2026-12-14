// In-process driver over MemoryStore with a fake clock. Used for the fault-free oracle and for the
// crash-simulation property test. Resolves approvals with the same deterministic rule as the
// multi-process harness, so results are comparable.
import {
  MemoryStore,
  Registry,
  RunExecution,
  isTerminalStatus,
  type ExecutionHooks,
  type ExecutorDeps,
  type Signal,
  type Store,
} from '@ratchet/core';
import { MockProvider, pricing } from '@ratchet/llm';
import { MemoryEffects, approvalDecision, createChaosRuntime, toolResult, type EffectsBackend } from './runtime.ts';
import type { Op } from './spec.ts';

/** How a human resolves approvals in chaos runs: deterministic decision; outcome_unknown is checked against the external world. */
export async function resolveForChaos(store: Store, effects: EffectsBackend, s: Signal): Promise<void> {
  if (s.kind === 'outcome_unknown') {
    const req = s.request as { idempotencyKey: string; args: { v: string } };
    const happened = await effects.applied(req.idempotencyKey);
    await store.resolveSignal(
      s.runId,
      s.key,
      happened
        ? { decision: 'mark_done', by: 'chaos-approver', result: toolResult(req.args.v) }
        : { decision: 'retry', by: 'chaos-approver' },
    );
  } else {
    await store.resolveSignal(s.runId, s.key, { decision: approvalDecision(s.runId, s.key), by: 'chaos-approver' });
  }
}

export interface MemoryWorld {
  store: MemoryStore;
  effects: MemoryEffects;
  deps: ExecutorDeps;
  advance(ms: number): void;
}

export function memoryWorld(opts: { hooks?: ExecutionHooks } = {}): MemoryWorld {
  let t = Date.parse('2026-01-01T00:00:00Z');
  const store = new MemoryStore(() => t);
  const effects = new MemoryEffects();
  const rt = createChaosRuntime(effects);
  const registry = new Registry().register(...rt.workflows);
  const deps: ExecutorDeps = {
    store,
    registry,
    providers: { mock: new MockProvider({ scenarios: rt.scenarios, onCall: rt.onLlmCall }) },
    pricing,
    backoffBaseMs: 0,
    hooks: opts.hooks,
  };
  return { store, effects, deps, advance: (ms) => (t += ms) };
}

/** Runs everything to completion: execute, resolve approvals, advance time; repeat. */
export async function driveToCompletion(
  w: MemoryWorld,
  opts: { leaseMs?: number; maxRounds?: number; deps?: ExecutorDeps } = {},
): Promise<void> {
  const deps = opts.deps ?? w.deps;
  for (let round = 0; round < (opts.maxRounds ?? 500); round++) {
    for (;;) {
      const c = await w.store.claimRun('driver', opts.leaseMs ?? 30_000);
      if (!c) break;
      await new RunExecution(deps, c).start();
    }
    for (const s of await w.store.listSignals({ status: 'pending' })) await resolveForChaos(w.store, w.effects, s);
    const open = (await w.store.listRuns()).filter((r) => !isTerminalStatus(r.status));
    if (open.length === 0) return;
    w.advance(10_000); // wake timers, expire abandoned leases
  }
  throw new Error('driveToCompletion: runs did not finish');
}

export interface ChaosInput {
  id: string;
  ops: Op[];
  seed: string;
}

/** Fault-free reference results, keyed by root run id. */
export async function oracle(inputs: ChaosInput[]): Promise<Map<string, { status: string; result: unknown; treeSize: number }>> {
  const w = memoryWorld();
  for (const i of inputs) {
    await w.store.createRun({ id: i.id, workflow: 'chaos', workflowVersion: 1, input: { ops: i.ops, seed: i.seed } });
  }
  await driveToCompletion(w);
  const out = new Map<string, { status: string; result: unknown; treeSize: number }>();
  for (const i of inputs) {
    const r = (await w.store.getRun(i.id))!;
    const tree = await w.store.listRuns({ rootRunId: i.id });
    out.set(i.id, { status: r.status, result: r.result, treeSize: tree.length });
  }
  return out;
}
