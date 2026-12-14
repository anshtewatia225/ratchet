// Deterministic mock LLM provider. A scenario maps a request to a reply as a pure function of the
// request, so a re-issued call (after a crash) gets the same answer. Faults are injected from a
// seeded PRNG: rate limits, server errors and timeouts (retryable), plus malformed tool-call JSON
// and truncated output (returned as data for the agent to handle).
import {
  LlmProviderError,
  fnv1a,
  prng,
  sleep,
  type LlmCallContext,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmToolCall,
} from '@ratchet/core';

export interface MockReply {
  text?: string;
  toolCalls?: { name: string; arguments: unknown }[];
}

export type Scenario = (req: LlmRequest) => MockReply;

export interface MockFaults {
  /** Probability per call of a 429. */
  rateLimit?: number;
  /** Probability per call of a 500. */
  serverError?: number;
  /** Probability per call of a timeout. */
  timeout?: number;
  /** Probability that the first tool call's JSON is malformed. */
  malformedToolJson?: number;
  /** Probability that the text is cut off (stopReason max_tokens). */
  truncate?: number;
}

export interface MockCall {
  req: LlmRequest;
  ctx: LlmCallContext;
  outcome: 'ok' | 'rate_limit' | 'server' | 'timeout';
}

export interface MockProviderOptions {
  scenarios: Record<string, Scenario>;
  defaultScenario?: string;
  faults?: MockFaults;
  /** Simulated latency range in ms. */
  latencyMs?: [number, number];
  seed?: number;
  onCall?: (call: MockCall) => void | Promise<void>;
}

const tokens = (s: string) => Math.max(1, Math.ceil(s.length / 4));

export class MockProvider implements LlmProvider {
  readonly name = 'mock';
  calls = 0;
  private readonly rand: () => number;

  constructor(private readonly opts: MockProviderOptions) {
    this.rand = prng(opts.seed ?? 42);
  }

  async complete(req: LlmRequest, ctx: LlmCallContext): Promise<LlmResponse> {
    this.calls++;
    const f = this.opts.faults ?? {};
    const [lo, hi] = this.opts.latencyMs ?? [0, 0];
    const latency = lo + Math.floor(this.rand() * (hi - lo + 1));
    const roll = this.rand();
    let outcome: MockCall['outcome'] = 'ok';
    if (roll < (f.rateLimit ?? 0)) outcome = 'rate_limit';
    else if (roll < (f.rateLimit ?? 0) + (f.serverError ?? 0)) outcome = 'server';
    else if (roll < (f.rateLimit ?? 0) + (f.serverError ?? 0) + (f.timeout ?? 0)) outcome = 'timeout';
    await this.opts.onCall?.({ req, ctx, outcome });
    await sleep(latency, ctx.signal);
    if (outcome === 'rate_limit') throw new LlmProviderError('rate_limit', 'mock: 429 rate limited', 0);
    if (outcome === 'server') throw new LlmProviderError('server', 'mock: 500 internal error');
    if (outcome === 'timeout') throw new LlmProviderError('timeout', 'mock: request timed out');

    const key = (req.metadata?.scenario as string | undefined) ?? this.opts.defaultScenario ?? 'echo';
    const scenario = this.opts.scenarios[key] ?? ECHO;
    const reply = scenario(req);
    const reqHash = fnv1a(JSON.stringify(req.messages));
    let text = reply.text ?? '';
    let stopReason: LlmResponse['stopReason'] = reply.toolCalls?.length ? 'tool_use' : 'end_turn';
    const toolCalls: LlmToolCall[] = (reply.toolCalls ?? []).map((c, i) => ({
      id: `call_${reqHash}_${i}`,
      name: c.name,
      arguments: c.arguments,
    }));
    if (toolCalls[0] && this.rand() < (f.malformedToolJson ?? 0)) {
      toolCalls[0] = {
        ...toolCalls[0],
        arguments: null,
        parseError: `Unexpected token in JSON at position ${3 + Math.floor(this.rand() * 20)}`,
      };
    }
    if (text && this.rand() < (f.truncate ?? 0)) {
      text = text.slice(0, Math.max(1, Math.floor(text.length / 2)));
      stopReason = 'max_tokens';
    }
    const prompt = (req.system ?? '') + req.messages.map((m) => m.content).join('\n');
    return {
      model: req.model,
      text,
      toolCalls,
      stopReason,
      usage: {
        inputTokens: tokens(prompt),
        outputTokens: tokens(text + JSON.stringify(reply.toolCalls ?? [])),
      },
    };
  }
}

export const ECHO: Scenario = (req) => {
  const last = [...req.messages].reverse().find((m) => m.role === 'user');
  return { text: `echo: ${last?.content ?? ''}` };
};

/** A scripted conversation: the reply is chosen by how many assistant turns came before. */
export function scripted(turns: MockReply[]): Scenario {
  return (req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    return turns[Math.min(n, turns.length - 1)] ?? { text: '' };
  };
}
