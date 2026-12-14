import {
  MemoryStore,
  Registry,
  RunExecution,
  type ExecutionOutcome,
  type ExecutorDeps,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
} from '../src/index.ts';

export function setup(extra: Partial<ExecutorDeps> = {}) {
  let t = Date.parse('2026-01-01T00:00:00Z');
  const store = new MemoryStore(() => t);
  const registry = new Registry();
  const deps: ExecutorDeps = {
    store,
    registry,
    backoffBaseMs: 0,
    inlineSleepMaxMs: 50,
    idleTimeoutMs: 2000,
    ...extra,
  };
  return {
    store,
    registry,
    deps,
    advance: (ms: number) => {
      t += ms;
    },
    now: () => t,
  };
}

/** Claims and executes runs until nothing is claimable. */
export async function drain(deps: ExecutorDeps, max = 200): Promise<ExecutionOutcome[]> {
  const outcomes: ExecutionOutcome[] = [];
  for (let i = 0; i < max; i++) {
    const claim = await deps.store.claimRun('w1', 30_000);
    if (!claim) break;
    outcomes.push(await new RunExecution(deps, claim).start());
  }
  return outcomes;
}

export async function startRun(deps: ExecutorDeps, id: string, workflow: string, input: unknown = null) {
  return deps.store.createRun({
    id,
    workflow,
    workflowVersion: deps.registry.latestVersion(workflow) ?? 1,
    input,
  });
}

/** Deterministic fake LLM: echoes the last user message. Counts calls. */
export class EchoLlm implements LlmProvider {
  readonly name = 'echo';
  calls = 0;
  failuresBeforeSuccess = 0;
  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.calls++;
    if (this.failuresBeforeSuccess > 0) {
      this.failuresBeforeSuccess--;
      const { LlmProviderError } = await import('../src/index.ts');
      throw new LlmProviderError('rate_limit', '429 too many requests', 0);
    }
    const last = [...req.messages].reverse().find((m) => m.role === 'user');
    return {
      model: req.model,
      text: `${req.system ? `[${req.system}] ` : ''}echo: ${last?.content ?? ''}`,
      toolCalls: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

export class Crash extends Error {}
