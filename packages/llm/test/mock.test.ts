import { describe, expect, it } from 'vitest';
import { LlmProviderError } from '@ratchet/core';
import { MockProvider, scripted } from '../src/index.ts';

const ctx = () => ({ runId: 'r', stepId: '1', attempt: 1, signal: new AbortController().signal });

describe('MockProvider', () => {
  it('scripted scenarios pick the reply by assistant-turn count', async () => {
    const p = new MockProvider({
      scenarios: { s: scripted([{ toolCalls: [{ name: 'search', arguments: { q: 'x' } }] }, { text: 'done' }]) },
    });
    const r1 = await p.complete({ model: 'm', messages: [{ role: 'user', content: 'go' }], metadata: { scenario: 's' } }, ctx());
    expect(r1.stopReason).toBe('tool_use');
    expect(r1.toolCalls[0]).toMatchObject({ name: 'search', arguments: { q: 'x' } });
    const r2 = await p.complete(
      {
        model: 'm',
        messages: [
          { role: 'user', content: 'go' },
          { role: 'assistant', content: '', toolCalls: r1.toolCalls },
        ],
        metadata: { scenario: 's' },
      },
      ctx(),
    );
    expect(r2.text).toBe('done');
  });

  it('is deterministic: the same request gets the same response', async () => {
    const a = new MockProvider({ scenarios: {}, seed: 1 });
    const b = new MockProvider({ scenarios: {}, seed: 99 });
    const req = { model: 'm', messages: [{ role: 'user' as const, content: 'hello' }] };
    expect(await a.complete(req, ctx())).toEqual(await b.complete(req, ctx()));
  });

  it('injects each retryable fault type', async () => {
    for (const [fault, kind] of [
      ['rateLimit', 'rate_limit'],
      ['serverError', 'server'],
      ['timeout', 'timeout'],
    ] as const) {
      const p = new MockProvider({ scenarios: {}, faults: { [fault]: 1 } });
      const err = await p.complete({ model: 'm', messages: [] }, ctx()).catch((e) => e);
      expect(err).toBeInstanceOf(LlmProviderError);
      expect((err as LlmProviderError).kind).toBe(kind);
      expect((err as LlmProviderError).retryable).toBe(true);
    }
  });

  it('returns malformed tool JSON and truncation as data', async () => {
    const p = new MockProvider({
      scenarios: { s: () => ({ text: 'a long answer here', toolCalls: [{ name: 't', arguments: { a: 1 } }] }) },
      faults: { malformedToolJson: 1, truncate: 1 },
    });
    const r = await p.complete({ model: 'm', messages: [], metadata: { scenario: 's' } }, ctx());
    expect(r.toolCalls[0]!.arguments).toBeNull();
    expect(r.toolCalls[0]!.parseError).toMatch(/Unexpected token/);
    expect(r.stopReason).toBe('max_tokens');
    expect(r.text.length).toBeLessThan('a long answer here'.length);
  });
});
