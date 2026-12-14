// Demo workload: a research agent that plans, fans out to 3 tool-using sub-agents (child runs),
// drafts a report, waits for human approval, then publishes (an at-most-once side effect).
// Runs on the mock provider by default, so the demo is free and deterministic.
import { z } from 'zod';
import {
  defineTool,
  defineWorkflow,
  fnv1a,
  type LlmMessage,
  type LlmToolSpec,
  type WorkflowContext,
} from '@ratchet/core';
import { scripted, type Scenario } from '@ratchet/llm';

// ---- tools ----

export const webSearch = defineTool({
  name: 'web_search',
  description: 'Search the web and return the top results.',
  schema: z.object({ query: z.string().min(1) }),
  semantics: 'idempotent',
  retries: 2,
  untrustedOutput: true, // web content is outside the trust boundary (used by Phase 3)
  run: async ({ query }) => {
    const h = fnv1a(query);
    return [0, 1, 2].map((i) => ({
      title: `${query} - source ${i + 1}`,
      url: `https://example.com/${h}/${i}`,
      snippet: `Finding ${i + 1} about ${query} (ref ${h.slice(0, 4)}${i}).`,
    }));
  },
});

export const publishReport = defineTool({
  name: 'publish_report',
  description: 'Publish the final report. Not idempotent: must not run twice.',
  schema: z.object({ title: z.string(), body: z.string() }),
  semantics: 'at-most-once',
  run: async ({ title }, ctx) => ({
    url: `https://reports.example.com/${fnv1a(title + ctx.idempotencyKey)}`,
  }),
});

const searchSpec: LlmToolSpec = {
  name: webSearch.name,
  description: webSearch.description,
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
};

// ---- mock scenarios ----

const lastUser = (msgs: LlmMessage[]) => [...msgs].reverse().find((m) => m.role === 'user')?.content ?? '';

export const researchScenarios: Record<string, Scenario> = {
  'research.plan': (req) => {
    const q = lastUser(req.messages).replace(/\?$/, '');
    return {
      text: JSON.stringify({
        topics: [`${q}: background`, `${q}: current approaches`, `${q}: open problems`],
      }),
    };
  },
  'research.subagent': (req) => {
    const topic = lastUser(req.messages).replace(/^Research: /, '');
    return scripted([
      { text: `Searching for ${topic}.`, toolCalls: [{ name: 'web_search', arguments: { query: topic } }] },
      {
        text: `Narrowing down.`,
        toolCalls: [{ name: 'web_search', arguments: { query: `${topic} recent results` } }],
      },
      { text: `Summary of ${topic}: three sources agree on the main points; one open question remains.` },
    ])(req);
  },
  'research.draft': (req) => ({
    text: `${req.system?.includes('bullet') ? '- ' : ''}Report: ${lastUser(req.messages).slice(0, 160)}...`,
  }),
};

// ---- workflows ----

const SUB_SYSTEM = 'You are a research sub-agent. Use web_search, then summarize your findings.';

export const subagent = defineWorkflow('subagent', 1, async (ctx: WorkflowContext, input: { topic: string }) => {
  const messages: LlmMessage[] = [{ role: 'user', content: `Research: ${input.topic}` }];
  for (let turn = 0; turn < 6; turn++) {
    const r = await ctx.llm(`turn-${turn}`, {
      model: 'mock-small',
      system: SUB_SYSTEM,
      messages,
      tools: [searchSpec],
      metadata: { scenario: 'research.subagent' },
    });
    messages.push({ role: 'assistant', content: r.text, toolCalls: r.toolCalls });
    if (r.toolCalls.length === 0) return { topic: input.topic, findings: r.text, turns: turn + 1 };
    for (const call of r.toolCalls) {
      let content: string;
      let isError = false;
      if (call.parseError) {
        // Malformed JSON from the model is data: tell it and let it try again.
        content = `Your tool call arguments were not valid JSON: ${call.parseError}`;
        isError = true;
      } else {
        try {
          content = JSON.stringify(await ctx.tool(webSearch, call.arguments as { query: string }));
        } catch (e) {
          content = `Tool error: ${(e as Error).message}`;
          isError = true;
        }
      }
      messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content, isError });
    }
  }
  return { topic: input.topic, findings: 'Stopped: turn budget exhausted.', turns: 6 };
});

export const research = defineWorkflow(
  'research',
  1,
  async (ctx: WorkflowContext, input: { question: string; autoApprove?: boolean }) => {
    const plan = await ctx.llm('plan', {
      model: 'mock-large',
      system: 'Split the question into exactly 3 research topics. Reply as JSON: {"topics": [...]}.',
      messages: [{ role: 'user', content: input.question }],
      metadata: { scenario: 'research.plan' },
    });
    const topics = (JSON.parse(plan.text) as { topics: string[] }).topics.slice(0, 3);

    const findings = await ctx.parallel(
      topics.map((topic, i) => (c: WorkflowContext) =>
        c.child<{ topic: string; findings: string }>(`sub-agent ${i + 1}`, 'subagent', { topic }),
      ),
    );

    const draft = await ctx.llm('draft', {
      model: 'mock-large',
      system: 'Write a short report from the findings.',
      messages: [{ role: 'user', content: findings.map((f) => `${f.topic}: ${f.findings}`).join('\n') }],
      metadata: { scenario: 'research.draft' },
    });

    const approval = input.autoApprove
      ? { approved: true, decision: 'approve' as const }
      : await ctx.waitForApproval(
          'publish?',
          { question: input.question, draft: draft.text },
          { timeoutMs: 24 * 3600_000, reason: 'Review the draft before it is published' },
        );
    if (!approval.approved) return { published: false, decision: approval.decision, draft: draft.text };

    const pub = await ctx.tool(publishReport, { title: input.question, body: draft.text });
    return { published: true, url: pub.url, topics: topics.length };
  },
);

export const researchWorkflows = [research, subagent];
