// Adapter for any OpenAI-compatible Chat Completions API: OpenRouter, OpenAI, Groq, local servers.
// It maps ratchet's provider-neutral request to /chat/completions and back, and turns HTTP and
// network failures into LlmProviderError kinds the executor knows how to retry.
import {
  LlmProviderError,
  type LlmCallContext,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmToolCall,
} from '@ratchet/core';

export interface OpenAICompatibleOptions {
  /** e.g. https://openrouter.ai/api/v1 */
  baseUrl: string;
  apiKey: string;
  /** Provider key used in the journal and price lookups. Default 'openai-compatible'. */
  name?: string;
  /** Per-request timeout. Default 120s. */
  timeoutMs?: number;
  /** Extra headers (OpenRouter uses HTTP-Referer / X-Title for attribution). */
  headers?: Record<string, string>;
  /** Ask OpenRouter to report the actual cost of each call in `usage.cost`. Default true. */
  usageAccounting?: boolean;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

// ---- wire types (only the fields we use) ----

interface WireToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

type WireMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: WireToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface WireResponse {
  model?: string;
  choices?: {
    message?: { content?: string | null; tool_calls?: WireToolCall[] | null };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    cost?: number;
  };
  error?: { message?: string; code?: number | string; metadata?: { raw?: unknown; provider_name?: string } };
}

export function toWireMessages(req: LlmRequest): WireMessage[] {
  const out: WireMessage[] = [];
  if (req.system) out.push({ role: 'system', content: req.system });
  for (const m of req.messages) out.push(toWire(m));
  return out;
}

function toWire(m: LlmMessage): WireMessage {
  switch (m.role) {
    case 'user':
      return { role: 'user', content: m.content };
    case 'assistant':
      return {
        role: 'assistant',
        content: m.content || null,
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: 'function' as const,
                // A call whose JSON was malformed is replayed as an empty object, so the
                // conversation stays well-formed; the tool message explains the error.
                function: { name: c.name, arguments: c.parseError ? '{}' : JSON.stringify(c.arguments ?? {}) },
              })),
            }
          : {}),
      };
    case 'tool':
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
  }
}

export function fromWireToolCall(c: WireToolCall, i: number): LlmToolCall {
  const raw = c.function?.arguments ?? '';
  const id = c.id || `call_${i}`;
  const name = c.function?.name ?? '';
  if (raw.trim() === '') return { id, name, arguments: {} };
  try {
    return { id, name, arguments: JSON.parse(raw) };
  } catch (e) {
    return { id, name, arguments: null, parseError: (e as Error).message };
  }
}

const STOP: Record<string, LlmResponse['stopReason']> = {
  stop: 'end_turn',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  length: 'max_tokens',
};

function retryAfterMs(h: Headers): number | undefined {
  const v = h.get('retry-after');
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.min(secs * 1000, 120_000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, Math.min(at - Date.now(), 120_000)) : undefined;
}

/** OpenRouter's top-level message is often just "Provider returned error"; the cause is in metadata. */
function describeError(e: NonNullable<WireResponse['error']>): string {
  const msg = e.message ?? 'unknown';
  const raw = e.metadata?.raw;
  if (raw === undefined || raw === null || raw === '') return msg;
  const detail = (typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 300);
  return `${msg}${e.metadata?.provider_name ? ` (${e.metadata.provider_name})` : ''}: ${detail}`;
}

function errorForStatus(status: number, message: string, h?: Headers): LlmProviderError {
  if (status === 429) return new LlmProviderError('rate_limit', message, h ? retryAfterMs(h) : undefined);
  // 402 = out of credits on OpenRouter. Retrying won't help, so it is not retryable.
  if (status === 401 || status === 402 || status === 403) return new LlmProviderError('auth', message);
  if (status === 408) return new LlmProviderError('timeout', message);
  if (status >= 500) return new LlmProviderError('server', message);
  return new LlmProviderError('invalid_request', message);
}

export class OpenAICompatibleProvider implements LlmProvider {
  readonly name: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: OpenAICompatibleOptions) {
    this.name = opts.name ?? 'openai-compatible';
    this.fetchFn = opts.fetch ?? fetch;
  }

  buildBody(req: LlmRequest): Record<string, unknown> {
    return {
      model: req.model,
      messages: toWireMessages(req),
      ...(req.tools?.length
        ? {
            tools: req.tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
      ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(this.opts.usageAccounting !== false ? { usage: { include: true } } : {}),
    };
  }

  async complete(req: LlmRequest, ctx: LlmCallContext): Promise<LlmResponse> {
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 120_000);
    const signal = AbortSignal.any([ctx.signal, timeout]);
    let res: Response;
    try {
      res = await this.fetchFn(`${this.opts.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.opts.apiKey}`,
          ...this.opts.headers,
        },
        body: JSON.stringify(this.buildBody(req)),
        signal,
      });
    } catch (e) {
      if (ctx.signal.aborted) throw e; // the execution is stopping; not a provider failure
      if (timeout.aborted) throw new LlmProviderError('timeout', `request timed out after ${this.opts.timeoutMs ?? 120_000} ms`);
      throw new LlmProviderError('server', `network error: ${(e as Error).message}`);
    }

    const text = await res.text().catch(() => '');
    let body: WireResponse = {};
    try {
      body = text ? (JSON.parse(text) as WireResponse) : {};
    } catch {
      if (res.ok) throw new LlmProviderError('server', `non-JSON response: ${text.slice(0, 200)}`);
    }
    if (!res.ok) {
      throw errorForStatus(res.status, `HTTP ${res.status}: ${body.error ? describeError(body.error) : text.slice(0, 300)}`, res.headers);
    }
    // OpenRouter sometimes reports an upstream failure inside a 200 response.
    if (body.error) {
      const code = Number(body.error.code);
      throw errorForStatus(Number.isFinite(code) ? code : 502, `provider error: ${describeError(body.error)}`);
    }
    const choice = body.choices?.[0];
    if (!choice?.message) throw new LlmProviderError('server', 'response has no choices');

    const toolCalls = (choice.message.tool_calls ?? []).map(fromWireToolCall);
    const finish = choice.finish_reason ?? '';
    const u = body.usage ?? {};
    return {
      model: body.model ?? req.model,
      text: choice.message.content ?? '',
      toolCalls,
      stopReason: STOP[finish] ?? (toolCalls.length ? 'tool_use' : 'other'),
      usage: {
        inputTokens: u.prompt_tokens ?? 0,
        outputTokens: u.completion_tokens ?? 0,
        ...(u.prompt_tokens_details?.cached_tokens !== undefined
          ? { cachedInputTokens: u.prompt_tokens_details.cached_tokens }
          : {}),
        ...(typeof u.cost === 'number' ? { costUsd: u.cost } : {}),
      },
    };
  }
}

/** Convenience: an OpenRouter provider from environment variables. */
export function openRouterFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAICompatibleProvider | null {
  const apiKey = env.OPENROUTER_API_KEY;
  if (!apiKey) return null;
  return new OpenAICompatibleProvider({
    name: 'openrouter',
    baseUrl: env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1',
    apiKey,
    headers: { 'X-Title': 'ratchet' },
  });
}
