// What a worker can run: the example workflows, the chaos workload and the coding agent. The mock
// provider is always there; OpenRouter is added when OPENROUTER_API_KEY is set.
import path from 'node:path';
import type pg from 'pg';
import { Registry, type LlmProvider, type PricingFn } from '@ratchet/core';
import { MockProvider, openRouterFromEnv, pricing, type MockFaults } from '@ratchet/llm';
import { researchScenarios, researchWorkflows } from '@ratchet/examples-research';
import { MemoryEffects, PgEffects, createChaosRuntime } from '@ratchet/chaos';
import { REPO_ROOT, createAgentWorkflow, practiceScenarios } from '@ratchet/agent';
import { LocalRunner, Sandbox } from '@ratchet/sandbox';

export interface RuntimeOptions {
  /** Pool for the chaos "external world" tables. Only set when running chaos tests. */
  chaosPool?: pg.Pool;
  mockLatencyMs?: [number, number];
  mockFaults?: MockFaults;
  seed?: number;
  /** Where agent worktrees live. Workers that may take over each other's runs must share it. */
  sandboxRoot?: string;
}

export interface Runtime {
  registry: Registry;
  providers: Record<string, LlmProvider>;
  defaultProvider: string;
  pricing: PricingFn;
}

export function buildRuntime(opts: RuntimeOptions = {}): Runtime {
  const chaos = createChaosRuntime(opts.chaosPool ? new PgEffects(opts.chaosPool) : new MemoryEffects());
  const agent = createAgentWorkflow({
    sandbox: new Sandbox(opts.sandboxRoot ?? path.join(REPO_ROOT, '.data', 'sandboxes')),
    runner: new LocalRunner(),
  });
  const registry = new Registry().register(...researchWorkflows, ...chaos.workflows, agent);
  const mock = new MockProvider({
    scenarios: { ...researchScenarios, ...chaos.scenarios, ...practiceScenarios },
    latencyMs: opts.mockLatencyMs,
    faults: opts.mockFaults,
    seed: opts.seed,
    onCall: opts.chaosPool ? chaos.onLlmCall : undefined,
  });
  const providers: Record<string, LlmProvider> = { mock };
  const openrouter = openRouterFromEnv();
  if (openrouter) providers.openrouter = openrouter;
  return { registry, providers, defaultProvider: 'mock', pricing };
}

export function parseRange(s: string | undefined, fallback: [number, number]): [number, number] {
  if (!s) return fallback;
  const [a, b] = s.split('-').map(Number);
  return [a ?? fallback[0], b ?? a ?? fallback[1]];
}
