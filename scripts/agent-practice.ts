// pnpm agent:practice [--model <id>] [--provider openrouter|mock] [--max-turns 20] [--max-cost 0.05]
// Runs the coding agent on the practice task in-process (in-memory store) and prints each turn.
// With --provider openrouter, needs OPENROUTER_API_KEY (read from .env if present).
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { MemoryStore, Registry, RunExecution, type LlmProvider } from '@ratchet/core';
import { MockProvider, openRouterFromEnv, pricing } from '@ratchet/llm';
import { LocalRunner, Sandbox } from '@ratchet/sandbox';
import { REPO_ROOT, createAgentWorkflow, findTestPython, practiceScenarios, practiceTask, type AgentResult } from '@ratchet/agent';

if (existsSync(path.join(REPO_ROOT, '.env'))) process.loadEnvFile(path.join(REPO_ROOT, '.env'));

const { values } = parseArgs({
  options: {
    provider: { type: 'string', default: 'mock' },
    model: { type: 'string' },
    'max-turns': { type: 'string', default: '20' },
    'max-cost': { type: 'string', default: '0.05' },
    keep: { type: 'boolean', default: false },
  },
});

const python = findTestPython();
if (!python) {
  console.error('No Python with pytest. Create one: python -m venv .data/pyenv, then install pytest into it.');
  process.exit(1);
}

const providers: Record<string, LlmProvider> = { mock: new MockProvider({ scenarios: practiceScenarios }) };
const openrouter = openRouterFromEnv();
if (openrouter) providers.openrouter = openrouter;
if (!providers[values.provider]) {
  console.error(`Provider "${values.provider}" is not available.${values.provider === 'openrouter' ? ' Set OPENROUTER_API_KEY in .env.' : ''}`);
  process.exit(1);
}
const model = values.model ?? (values.provider === 'mock' ? 'mock-small' : undefined);
if (!model) {
  console.error('Pass --model, e.g. --model <openrouter model id>');
  process.exit(1);
}

const dir = mkdtempSync(path.join(os.tmpdir(), 'ratchet-practice-'));
const env = { sandbox: new Sandbox(path.join(dir, 'sandbox')), runner: new LocalRunner() };
const store = new MemoryStore();
const registry = new Registry().register(createAgentWorkflow(env));
const task = await practiceTask(path.join(dir, 'origin'), python);
await store.createRun({
  id: 'practice',
  workflow: 'coding-agent',
  workflowVersion: 1,
  input: {
    task,
    model,
    provider: values.provider,
    maxTurns: Number(values['max-turns']),
    maxCostUsd: Number(values['max-cost']),
    ...(values.provider === 'mock' ? { scenario: 'practice.fix' } : {}),
  },
});

console.log(`agent on the practice task · ${values.provider} · ${model}\n`);
let printed = 0;
const printNew = async () => {
  const events = await store.loadEvents('practice');
  for (const e of events.slice(printed)) {
    const p = e.payload as Record<string, unknown>;
    if (e.type === 'LlmCompleted') {
      const resp = p.response as { text: string; toolCalls: { name: string; arguments: unknown }[] };
      const u = p.usage as { inputTokens: number; outputTokens: number };
      console.log(`[${e.stepName}] ${resp.text.trim().slice(0, 300) || '(no text)'}  (${u.inputTokens}+${u.outputTokens} tok, $${(p.costUsd as number).toFixed(5)}, ${p.latencyMs} ms)`);
      for (const c of resp.toolCalls) console.log(`   → ${c.name} ${JSON.stringify(c.arguments).slice(0, 200)}`);
    } else if (e.type === 'ToolCompleted') {
      const r = p.result as { output: string; isError: boolean };
      console.log(`   ${r.isError ? '✗' : '✓'} ${e.stepName}: ${r.output.split('\n')[0]!.slice(0, 160)}`);
    } else if (e.type === 'StepFailed') {
      console.log(`   ✗ ${e.stepName} failed: ${JSON.stringify(p.error).slice(0, 300)}`);
    }
  }
  printed = events.length;
};
const timer = setInterval(() => void printNew(), 250);
const claim = (await store.claimRun('cli', 600_000))!;
// Free models on OpenRouter often return 429 when their upstream is busy: back off for up to about a minute.
const patience = values.provider === 'mock' ? {} : { backoffBaseMs: 2000, llmMaxAttempts: 8 };
const outcome = await new RunExecution({ store, registry, providers, defaultProvider: values.provider, pricing, ...patience }, claim).start();
clearInterval(timer);
await printNew();

const run = (await store.getRun('practice'))!;
console.log(`\nrun ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ''}`);
if (run.status === 'completed') {
  const r = run.result as AgentResult;
  console.log(`stop: ${r.stopReason} · turns ${r.turns} · tool calls ${r.toolCalls} · cost $${r.costUsd.toFixed(5)} · tests ${r.testsPassed ? 'PASS' : 'FAIL'}`);
  console.log(`\n${r.diff || '(empty diff)'}`);
} else if (run.error) {
  console.log(JSON.stringify(run.error, null, 2));
}
if (!values.keep) rmSync(dir, { recursive: true, force: true });
else console.log(`kept: ${dir}`);
process.exit(run.status === 'completed' && (run.result as AgentResult).testsPassed ? 0 : 1);
