// What a worker can run: the example workflows plus the chaos workload, on the mock provider.
// Phase 2 adds real providers here.
import type pg from 'pg';
import { Registry, type LlmProvider, type PricingFn } from '@ratchet/core';
import { MockProvider, pricing, type MockFaults } from '@ratchet/llm';
import { researchScenarios, researchWorkflows } from '@ratchet/examples-research';
import { MemoryEffects, PgEffects, createChaosRuntime } from '@ratchet/chaos';

export interface RuntimeOptions {
  /** Pool for the chaos "external world" tables. Only set when running chaos tests. */
  chaosPool?: pg.Pool;
  mockLatencyMs?: [number, number];
  mockFaults?: MockFaults;
  seed?: number;
}

export interface Runtime {
  registry: Registry;
  providers: Record<string, LlmProvider>;
  defaultProvider: string;
  pricing: PricingFn;
}

export function buildRuntime(opts: RuntimeOptions = {}): Runtime {
  const chaos = createChaosRuntime(opts.chaosPool ? new PgEffects(opts.chaosPool) : new MemoryEffects());
  const registry = new Registry().register(...researchWorkflows, ...chaos.workflows);
  const mock = new MockProvider({
    scenarios: { ...researchScenarios, ...chaos.scenarios },
    latencyMs: opts.mockLatencyMs,
    faults: opts.mockFaults,
    seed: opts.seed,
    onCall: opts.chaosPool ? chaos.onLlmCall : undefined,
  });
  return { registry, providers: { mock }, defaultProvider: 'mock', pricing };
}

export function parseRange(s: string | undefined, fallback: [number, number]): [number, number] {
  if (!s) return fallback;
  const [a, b] = s.split('-').map(Number);
  return [a ?? fallback[0], b ?? a ?? fallback[1]];
}
