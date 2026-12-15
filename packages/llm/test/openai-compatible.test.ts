import { describe, expect, it } from 'vitest';
import { LlmProviderError, type LlmCallContext, type LlmRequest } from '@ratchet/core';
import { OpenAICompatibleProvider } from '../src/openai-compatible.ts';

const ctx = (): LlmCallContext => ({ runId: 'r', stepId: '1', attempt: 1, signal: new AbortController().signal });

function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const seen: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  }) as unknown as typeof fetch;
  return { fn, seen };
}

const provider = (f: typeof fetch) => new OpenAICompatibleProvider({ baseUrl: 'https://x.test/v1/', apiKey: 'k', fetch: f });

const req: LlmRequest = {
  model: 'some/model',
  system: 'be brief',
  messages: [
    { role: 'user', content: 'fix it' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.py' } }] },
    { role: 'tool', toolCallId: 'c1', name: 'read_file', content: 'print(1)' },
  ],
  tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
  maxTokens: 100,
  metadata: { scenario: 'not-sent' },
};

describe('OpenAICompatibleProvider', () => {
  it('maps the request to the chat completions wire format', async () => {
    const f = fakeFetch(200, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} });
    await provider(f.fn).complete(req, ctx());
    expect(f.seen[0]!.url).toBe('https://x.test/v1/chat/completions');
    const body = JSON.parse(f.seen[0]!.init.body as string);
    expect(body.messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'fix it' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.py"}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'print(1)' },
    ]);
    expect(body.tools[0]).toEqual({
      type: 'function',
      function: { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
    });
    expect(body.max_tokens).toBe(100);
    expect(body.metadata).toBeUndefined();
    expect(body.usage).toEqual({ include: true });
    expect((f.seen[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer k');
  });

  it('parses tool calls, usage, cached tokens and provider-reported cost', async () => {
    const f = fakeFetch(200, {
      model: 'some/model-2025',
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              { id: 't1', type: 'function', function: { name: 'edit_file', arguments: '{"path":"a.py"}' } },
              { id: 't2', type: 'function', function: { name: 'list_dir', arguments: '' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 }, cost: 0.00042 },
    });
    const r = await provider(f.fn).complete(req, ctx());
    expect(r.model).toBe('some/model-2025');
    expect(r.text).toBe('');
    expect(r.stopReason).toBe('tool_use');
    expect(r.toolCalls).toEqual([
      { id: 't1', name: 'edit_file', arguments: { path: 'a.py' } },
      { id: 't2', name: 'list_dir', arguments: {} },
    ]);
    expect(r.usage).toEqual({ inputTokens: 1000, outputTokens: 50, cachedInputTokens: 800, costUsd: 0.00042 });
  });

  it('returns malformed tool-call JSON as data, not an error', async () => {
    const f = fakeFetch(200, {
      choices: [
        { message: { content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'x', arguments: '{"a": ' } }] }, finish_reason: 'tool_calls' },
      ],
    });
    const r = await provider(f.fn).complete(req, ctx());
    expect(r.toolCalls[0]!.arguments).toBeNull();
    expect(r.toolCalls[0]!.parseError).toBeTruthy();
  });

  it('sends a malformed call back as {} so the conversation stays valid', async () => {
    const f = fakeFetch(200, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
    await provider(f.fn).complete(
      { model: 'm', messages: [{ role: 'assistant', content: 'x', toolCalls: [{ id: 'c', name: 'n', arguments: null, parseError: 'bad' }] }] },
      ctx(),
    );
    const body = JSON.parse(f.seen[0]!.init.body as string);
    expect(body.messages[0].tool_calls[0].function.arguments).toBe('{}');
  });

  it('maps length to max_tokens', async () => {
    const f = fakeFetch(200, { choices: [{ message: { content: 'cut' }, finish_reason: 'length' }] });
    expect((await provider(f.fn).complete(req, ctx())).stopReason).toBe('max_tokens');
  });

  const errorCases: [string, number, unknown, string, boolean][] = [
    ['429 with Retry-After', 429, { error: { message: 'slow down' } }, 'rate_limit', true],
    ['500', 500, 'oops', 'server', true],
    ['503', 503, { error: { message: 'overloaded' } }, 'server', true],
    ['401', 401, { error: { message: 'bad key' } }, 'auth', false],
    ['402 (out of credits)', 402, { error: { message: 'insufficient credits' } }, 'auth', false],
    ['400', 400, { error: { message: 'bad model' } }, 'invalid_request', false],
  ];
  for (const [label, status, body, kind, retryable] of errorCases) {
    it(`maps HTTP ${label} to ${kind}`, async () => {
      const f = fakeFetch(status, body, status === 429 ? { 'retry-after': '3' } : {});
      const err = await provider(f.fn).complete(req, ctx()).catch((e) => e);
      expect(err).toBeInstanceOf(LlmProviderError);
      expect(err.kind).toBe(kind);
      expect(err.retryable).toBe(retryable);
      if (status === 429) expect(err.retryAfterMs).toBe(3000);
    });
  }

  it("includes OpenRouter's metadata.raw (the real cause) in the error message", async () => {
    const f = fakeFetch(429, {
      error: { message: 'Provider returned error', code: 429, metadata: { raw: 'm is temporarily rate-limited upstream', provider_name: 'Acme' } },
    });
    const err = await provider(f.fn).complete(req, ctx()).catch((e) => e);
    expect(err.message).toBe('HTTP 429: Provider returned error (Acme): m is temporarily rate-limited upstream');
  });

  it('treats an error inside a 200 response (OpenRouter upstream failure) as an error', async () => {
    const f = fakeFetch(200, { error: { message: 'upstream died', code: 502 } });
    const err = await provider(f.fn).complete(req, ctx()).catch((e) => e);
    expect(err).toBeInstanceOf(LlmProviderError);
    expect(err.kind).toBe('server');
  });

  it('maps network failures to retryable server errors and timeouts to timeout', async () => {
    const boom = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const e1 = await provider(boom).complete(req, ctx()).catch((e) => e);
    expect(e1.kind).toBe('server');

    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_, rej) => init.signal!.addEventListener('abort', () => rej(new Error('aborted'))))) as unknown as typeof fetch;
    const p = new OpenAICompatibleProvider({ baseUrl: 'https://x.test/v1', apiKey: 'k', fetch: hang, timeoutMs: 50 });
    const e2 = await p.complete(req, ctx()).catch((e) => e);
    expect(e2.kind).toBe('timeout');
  });
});
