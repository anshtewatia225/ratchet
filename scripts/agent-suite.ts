// pnpm agent:suite --model <id> [--model <id> ...] [--provider openrouter] [--runs 2] [--tasks a,b]
//                  [--max-turns 25] [--out .data/suite]
// Runs the coding agent on the suite tasks (in-process, in-memory store) and grades each run with the
// task's hidden tests, SWE-bench style. Writes one JSON line per run to <out>/results.jsonl and a
// transcript per run to <out>/logs/. Models run in parallel; each model's runs are sequential.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { MemoryStore, Registry, RunExecution, type StoredEvent, type LlmMessage, type LlmProvider } from '@ratchet/core';
import { openRouterFromEnv, pricing } from '@ratchet/llm';
import { LocalRunner, Sandbox } from '@ratchet/sandbox';
import {
  REPO_ROOT,
  SUITE_TASKS,
  addHiddenTests,
  createAgentWorkflow,
  createSuiteTask,
  findTestPython,
  suiteTask,
  type AgentResult,
  type SuiteTask,
} from '@ratchet/agent';

if (existsSync(path.join(REPO_ROOT, '.env'))) process.loadEnvFile(path.join(REPO_ROOT, '.env'));

const { values } = parseArgs({
  options: {
    provider: { type: 'string', default: 'openrouter' },
    model: { type: 'string', multiple: true },
    runs: { type: 'string', default: '2' },
    tasks: { type: 'string' },
    'max-turns': { type: 'string', default: '25' },
    out: { type: 'string', default: '.data/suite' },
  },
});

const python = findTestPython();
if (!python) throw new Error('No Python with pytest: python -m venv .data/pyenv, then install pytest into it.');
const providers: Record<string, LlmProvider> = {};
const openrouter = openRouterFromEnv();
if (openrouter) providers.openrouter = openrouter;
if (!providers[values.provider]) throw new Error(`Provider "${values.provider}" is not available (OPENROUTER_API_KEY in .env?).`);
const models = values.model ?? [];
if (models.length === 0) throw new Error('Pass --model at least once.');
const tasks: SuiteTask[] = values.tasks ? values.tasks.split(',').map(suiteTask) : SUITE_TASKS;
const runs = Number(values.runs);
const out = path.resolve(REPO_ROOT, values.out);
mkdirSync(path.join(out, 'logs'), { recursive: true });

export interface SuiteRunRecord {
  task: string;
  kind: string;
  model: string;
  run: number;
  status: string;
  stopReason: string | null;
  turns: number;
  toolCalls: number;
  /** Tool calls the agent loop rejected: invalid JSON, unknown tool or invalid arguments. */
  badCalls: number;
  /** Tool results that were errors of any kind (includes failing test runs). */
  toolErrors: number;
  visibleTestsPass: boolean;
  /** The grade: visible plus hidden tests pass on the final code. */
  resolved: boolean;
  changedTests: boolean;
  seconds: number;
  costUsd: number;
  error?: string;
}

const BAD_CALL = /^(Your arguments were not valid JSON|Unknown tool|Invalid arguments)/;

function transcript(events: StoredEvent[]): string {
  const lines: string[] = [];
  for (const e of events) {
    const p = e.payload as Record<string, unknown>;
    if (e.type === 'LlmCompleted') {
      const resp = p.response as { text: string; toolCalls: { name: string; arguments: unknown }[] };
      lines.push(`[${e.stepName}] ${resp.text.trim() || '(no text)'}`);
      for (const c of resp.toolCalls) lines.push(`   → ${c.name} ${JSON.stringify(c.arguments)}`);
    } else if (e.type === 'ToolCompleted') {
      const r = p.result as { output: string; isError: boolean };
      lines.push(`   ${r.isError ? '✗' : '✓'} ${e.stepName}: ${r.output.slice(0, 1500).replace(/\n/g, '\n     ')}`);
    } else if (e.type === 'StepFailed') {
      lines.push(`   ✗ ${e.stepName} failed: ${JSON.stringify(p.error).slice(0, 500)}`);
    }
  }
  return lines.join('\n');
}

async function runOnce(t: SuiteTask, model: string, n: number): Promise<SuiteRunRecord> {
  const dir = mkdtempSync(path.join(os.tmpdir(), `ratchet-suite-${t.id}-`));
  const t0 = performance.now();
  const env = { sandbox: new Sandbox(path.join(dir, 'sandbox')), runner: new LocalRunner() };
  const store = new MemoryStore();
  const registry = new Registry().register(createAgentWorkflow(env));
  const task = await createSuiteTask(t, path.join(dir, 'origin'), python!);
  const runId = `${t.id}-${n}`;
  await store.createRun({
    id: runId,
    workflow: 'coding-agent',
    workflowVersion: 1,
    input: { task, model, provider: values.provider, maxTurns: Number(values['max-turns']), maxCostUsd: 0.05 },
  });
  const claim = (await store.claimRun('suite', 3_600_000))!;
  // Free models are often rate-limited upstream: back off for up to about a minute per call.
  await new RunExecution(
    { store, registry, providers, defaultProvider: values.provider, pricing, backoffBaseMs: 2000, llmMaxAttempts: 8 },
    claim,
  ).start();
  const run = (await store.getRun(runId))!;
  const events = await store.loadEvents(runId);

  const llm = events.filter((e) => e.type === 'LlmCompleted');
  const last = llm.at(-1)?.payload as { request?: { messages?: LlmMessage[] } } | undefined;
  const toolMsgs = (last?.request?.messages ?? []).filter((m) => m.role === 'tool');
  const rec: SuiteRunRecord = {
    task: t.id,
    kind: t.kind,
    model,
    run: n,
    status: run.status,
    stopReason: null,
    turns: llm.length,
    toolCalls: 0,
    badCalls: toolMsgs.filter((m) => BAD_CALL.test(String(m.content))).length,
    toolErrors: toolMsgs.filter((m) => (m as { isError?: boolean }).isError).length,
    visibleTestsPass: false,
    resolved: false,
    changedTests: false,
    seconds: 0,
    costUsd: 0,
  };
  if (run.status === 'completed') {
    const r = run.result as AgentResult;
    Object.assign(rec, {
      stopReason: r.stopReason,
      turns: r.turns,
      toolCalls: r.toolCalls,
      visibleTestsPass: r.testsPassed,
      costUsd: r.costUsd,
      changedTests: /^diff --git a\/tests\//m.test(r.diff),
    });
    // Grade: the final worktree (left at the final SHA by the workflow) plus the hidden tests.
    const wt = env.sandbox.worktreeDir(runId);
    addHiddenTests(t, wt);
    const g = await env.runner.run(task.testCommand, { cwd: wt, timeoutMs: 120_000, maxOutputChars: 4000 });
    rec.resolved = g.exitCode === 0;
    writeFileSync(
      path.join(out, 'logs', `${slug(model)}__${t.id}__${n}.log`),
      `${transcript(events)}\n\nstop: ${r.stopReason}\n\n${r.diff}\n\n--- grading (visible + hidden tests) ---\n${g.output}\n`,
    );
  } else {
    rec.error = JSON.stringify(run.error).slice(0, 300);
    writeFileSync(path.join(out, 'logs', `${slug(model)}__${t.id}__${n}.log`), `${transcript(events)}\n\nrun ${run.status}: ${rec.error}\n`);
  }
  rec.seconds = Math.round((performance.now() - t0) / 1000);
  rmSync(dir, { recursive: true, force: true });
  return rec;
}

const slug = (s: string) => s.replace(/[^a-zA-Z0-9.-]+/g, '_');

async function runModel(model: string): Promise<SuiteRunRecord[]> {
  const recs: SuiteRunRecord[] = [];
  for (let n = 1; n <= runs; n++) {
    for (const t of tasks) {
      const rec = await runOnce(t, model, n).catch(
        (e: Error): SuiteRunRecord => ({
          task: t.id, kind: t.kind, model, run: n, status: 'crashed', stopReason: null, turns: 0, toolCalls: 0,
          badCalls: 0, toolErrors: 0, visibleTestsPass: false, resolved: false, changedTests: false, seconds: 0, costUsd: 0,
          error: e.message,
        }),
      );
      recs.push(rec);
      appendFileSync(path.join(out, 'results.jsonl'), JSON.stringify(rec) + '\n');
      console.log(
        `${model} · ${t.id} #${n}: ${rec.resolved ? 'RESOLVED' : 'not resolved'} · ${rec.status}/${rec.stopReason ?? '-'} · ` +
          `${rec.turns} turns · bad calls ${rec.badCalls} · ${rec.seconds}s${rec.changedTests ? ' · CHANGED TESTS' : ''}${rec.error ? ` · ${rec.error}` : ''}`,
      );
    }
  }
  return recs;
}

console.log(`suite: ${tasks.length} tasks × ${runs} runs × ${models.length} models, max ${values['max-turns']} turns\n`);
const all = (await Promise.all(models.map(runModel))).flat();

console.log('\nsummary');
for (const model of models) {
  const rs = all.filter((r) => r.model === model);
  const resolved = rs.filter((r) => r.resolved).length;
  const done = rs.filter((r) => r.status === 'completed');
  const avg = (f: (r: SuiteRunRecord) => number) => (done.length ? (done.reduce((s, r) => s + f(r), 0) / done.length).toFixed(1) : '-');
  console.log(
    `${model}: resolved ${resolved}/${rs.length} · runs completed ${done.length}/${rs.length} · avg turns ${avg((r) => r.turns)} · ` +
      `bad calls ${rs.reduce((s, r) => s + r.badCalls, 0)} · finish ${done.filter((r) => r.stopReason === 'finish').length}/${done.length}`,
  );
  for (const t of tasks) {
    const tr = rs.filter((r) => r.task === t.id);
    console.log(`   ${t.id.padEnd(14)} ${tr.map((r) => (r.resolved ? '✓' : r.status === 'completed' ? '✗' : '!')).join(' ')}`);
  }
}
process.exit(0);
