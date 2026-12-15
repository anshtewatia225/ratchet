// Provider-neutral LLM types. Adapters live in @ratchet/llm.
import type { Usage } from './events.ts';

export type LlmRole = 'user' | 'assistant' | 'tool';

export interface LlmToolCall {
  id: string;
  name: string;
  /** Parsed arguments, or null if the model produced invalid JSON (see parseError). */
  arguments: unknown;
  parseError?: string;
}

export type LlmMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: LlmToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean };

export interface LlmToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

export interface LlmRequest {
  /** Provider key in the executor's provider map. Defaults to the executor's default provider. */
  provider?: string;
  model: string;
  system?: string;
  messages: LlmMessage[];
  tools?: LlmToolSpec[];
  maxTokens?: number;
  temperature?: number;
  /** Free-form metadata (the mock provider uses `scenario`). Not sent to real providers. */
  metadata?: Record<string, unknown>;
}

export interface LlmResponse {
  model: string;
  text: string;
  toolCalls: LlmToolCall[];
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'other';
  usage: Usage;
  /**
   * USD cost of this call, set by the executor and journaled with the response, so a workflow can
   * enforce a cost budget that comes out the same on replay.
   */
  costUsd?: number;
}

export interface LlmCallContext {
  runId: string;
  stepId: string;
  /** 1-based attempt number within this execution of the step. */
  attempt: number;
  signal: AbortSignal;
}

export interface LlmProvider {
  readonly name: string;
  complete(req: LlmRequest, ctx: LlmCallContext): Promise<LlmResponse>;
}

/** USD cost of a call. */
export type PricingFn = (provider: string, model: string, usage: Usage) => number;
