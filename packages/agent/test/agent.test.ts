import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  MemoryStore,
  Registry,
  RunExecution,
  forkRun,
  replayRecordedRun,
  type ExecutorDeps,
  type ToolRunContext,
} from '@ratchet/core';
import { MockProvider, pricing } from '@ratchet/llm';
import { LocalRunner, Sandbox } from '@ratchet/sandbox';
import {
  createAgentTools,
  createAgentWorkflow,
  findTestPython,
  practiceScenarios,
  practiceTask,
  type AgentEnv,
  type AgentInput,
  type AgentResult,
} from '../src/index.ts';

const python = findTestPython();
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ratchet-agent-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
function setup() {
  const dir = path.join(tmp, `case-${++n}`);
  const env: AgentEnv = { sandbox: new Sandbox(path.join(dir, 'sandbox')), runner: new LocalRunner() };
  let t = Date.parse('2026-01-01T00:00:00Z');
  const store = new MemoryStore(() => t);
  const mock = new MockProvider({ scenarios: practiceScenarios });
  const registry = new Registry().register(createAgentWorkflow(env));
  const deps: ExecutorDeps = { store, registry, providers: { mock }, defaultProvider: 'mock', pricing, backoffBaseMs: 0 };
  return { dir, env, store, mock, registry, deps, advance: (ms: number) => void (t += ms) };
}

async function input(dir: string): Promise<AgentInput> {
  return { task: await practiceTask(path.join(dir, 'origin'), python!), model: 'mock-small', provider: 'mock', scenario: 'practice.fix' };
}

async function runToEnd(deps: ExecutorDeps, worker = 'w1') {
  for (let i = 0; i < 20; i++) {
    const claim = await deps.store.claimRun(worker, 1000);
    if (!claim) break;
    await new RunExecution(deps, claim).start();
  }
}

describe.skipIf(!python)('coding agent on the practice task (mock LLM, real git + pytest)', () => {
  it('fixes the bug: tests pass, diff has the fix, every tool step journaled with a SHA', async () => {
    const s = setup();
    await s.store.createRun({ id: 'a1', workflow: 'coding-agent', workflowVersion: 1, input: await input(s.dir) });
    await runToEnd(s.deps);

    const run = (await s.store.getRun('a1'))!;
    expect(run.status).toBe('completed');
    const r = run.result as AgentResult;
    expect(r.stopReason).toBe('finish');
    expect(r.testsPassed).toBe(true);
    expect(r.diff).toContain('-    return a - b');
    expect(r.diff).toContain('+    return a + b');
    expect(r.diff.match(/fixed add\(\)/g)).toHaveLength(1);
    expect(r.turns).toBe(7);
    expect(r.toolCalls).toBe(6);
    expect(r.costUsd).toBeGreaterThan(0);

    const tools = (await s.store.loadEvents('a1')).filter((e) => e.type === 'ToolCompleted');
    expect(tools.map((e) => e.stepName)).toEqual(['list_dir', 'read_file', 'run_tests', 'edit_file', 'shell', 'run_tests']);
    for (const e of tools) expect((e.payload as { result: { sha: string } }).result.sha).toMatch(/^[0-9a-f]{40}$/);
    // Repo files and test output come from outside the trust boundary (Phase 3 uses this).
    const firstTest = tools.find((e) => e.stepName === 'run_tests')!;
    expect(firstTest.source).toBe('untrusted');
    expect((firstTest.payload as { result: { output: string } }).result.output).toMatch(/1 failed/);
  });

  it('crash after a tool changed files but before its result was journaled: resumes without duplicating the change', async () => {
    const s = setup();
    await s.store.createRun({ id: 'a2', workflow: 'coding-agent', workflowVersion: 1, input: await input(s.dir) });
    // Hard "kill" just before the shell tool's result is written. The shell command already
    // appended a line to NOTES.md in the worktree.
    const crashing: ExecutorDeps = {
      ...s.deps,
      hooks: {
        beforeAppend: ({ events }) => {
          if (events.some((e) => e.type === 'ToolCompleted' && e.stepName === 'shell')) throw new Error('kill -9');
        },
      },
    };
    const first = await new RunExecution(crashing, (await s.store.claimRun('w1', 1000))!).start();
    expect(first.status).toBe('abandoned');
    const wt = s.env.sandbox.worktreeDir('a2');
    expect(readFileSync(path.join(wt, 'NOTES.md'), 'utf8')).toBe('- fixed add()\n'); // the side effect happened
    const callsBefore = s.mock.calls;

    s.advance(1500); // lease expires; another worker takes over
    await runToEnd(s.deps, 'w2');

    const r = (await s.store.getRun('a2'))!.result as AgentResult;
    expect(r.testsPassed).toBe(true);
    expect(r.diff.match(/fixed add\(\)/g)).toHaveLength(1); // re-executed from the same snapshot: once, not twice
    expect(readFileSync(path.join(wt, 'NOTES.md'), 'utf8')).toBe('- fixed add()\n');
    // Only the LLM turns after the crash were called again; no completed turn was repeated.
    expect(s.mock.calls - callsBefore).toBe(2);
    expect(s.mock.calls).toBe(7);
  });

  it('fork from a later turn starts from that turn\'s snapshot, in its own worktree', async () => {
    const s = setup();
    await s.store.createRun({ id: 'a3', workflow: 'coding-agent', workflowVersion: 1, input: await input(s.dir) });
    await runToEnd(s.deps);
    const events = await s.store.loadEvents('a3');
    const turn5 = events.find((e) => e.stepName === 'turn-5')!; // the "verify" turn, after the edit
    const callsBefore = s.mock.calls;

    const fork = await forkRun(s.store, 'a3', turn5.stepId!, { newRunId: 'a3-fork' });
    await runToEnd(s.deps);

    const r = (await s.store.getRun(fork.id))!.result as AgentResult;
    expect(r.testsPassed).toBe(true);
    expect(r.diff).toContain('+    return a + b'); // the edit came from the copied journal, not re-run
    expect(r.diff.match(/fixed add\(\)/g)).toHaveLength(1);
    expect(s.mock.calls - callsBefore).toBe(2); // only turn-5 and turn-6 ran live
    const forkWt = s.env.sandbox.worktreeDir('a3-fork');
    expect(forkWt).not.toBe(s.env.sandbox.worktreeDir('a3'));
    expect(readFileSync(path.join(forkWt, 'calc.py'), 'utf8')).toContain('return a + b');
    const forkTools = (await s.store.loadEvents(fork.id)).filter((e) => e.type === 'ToolCompleted' && e.leaseEpoch > 0);
    expect(forkTools.map((e) => e.stepName)).toEqual(['run_tests']); // the only tool call made live
  });

  it('a recorded run replays against the current code with no LLM, tool or sandbox calls', async () => {
    const s = setup();
    await s.store.createRun({ id: 'a4', workflow: 'coding-agent', workflowVersion: 1, input: await input(s.dir) });
    await runToEnd(s.deps);
    const run = (await s.store.getRun('a4'))!;
    // A registry whose environment would fail if anything touched it.
    const broken: AgentEnv = { sandbox: new Sandbox(path.join(s.dir, 'nonexistent')), runner: { kind: 'x', run: () => Promise.reject(new Error('called')) } };
    const report = await replayRecordedRun(new Registry().register(createAgentWorkflow(broken)), {
      run: { id: run.id, workflow: run.workflow, workflowVersion: run.workflowVersion, input: run.input },
      events: await s.store.loadEvents('a4'),
    });
    expect(report.ok).toBe(true);
    expect(existsSync(path.join(s.dir, 'nonexistent'))).toBe(false);
  });
});

describe.skipIf(!python)('agent tools', () => {
  const ctx = (runId: string): ToolRunContext => ({ runId, stepId: '1', idempotencyKey: `${runId}:1`, attempt: 1, signal: new AbortController().signal });

  async function env() {
    const s = setup();
    const task = await practiceTask(path.join(s.dir, 'origin'), python!);
    const sha = await s.env.sandbox.prepareBase({ source: task.repo, commit: task.baseCommit });
    const { tools } = createAgentTools(s.env);
    const sb = { source: task.repo, sha, testCommand: task.testCommand };
    const call = (name: string, args: Record<string, unknown>, runId = 't') => tools[name]!.run({ ...args, _sb: sb } as never, ctx(runId));
    return { call, sha, s, testCommand: task.testCommand };
  }

  it('reports bad paths, missing strings, ambiguous edits and existing files as errors for the model', async () => {
    const { call, sha } = await env();
    for (const p of ['../outside.txt', '/etc/passwd', '.git/config']) {
      const r = await call('read_file', { path: p });
      expect(r.isError, p).toBe(true);
    }
    expect((await call('edit_file', { path: 'calc.py', old_str: 'nope', new_str: 'x' })).output).toMatch(/not found/);
    expect((await call('edit_file', { path: 'calc.py', old_str: 'return a', new_str: 'x' })).output).toMatch(/appears 2 times/);
    expect((await call('create_file', { path: 'calc.py', content: 'x' })).output).toMatch(/already exists/);
    const ok = await call('create_file', { path: 'pkg/new.py', content: 'x = 1\n' });
    expect(ok.isError).toBe(false);
    expect(ok.sha).not.toBe(sha);
  });

  it('test runs see an edit even when file size and mtime are unchanged (no stale .pyc)', async () => {
    // Regression: on fast machines, a same-size edit within the same second as the previous test
    // run made Python reuse the cached bytecode of the buggy code. Pinning mtimes forces that case.
    const { call, testCommand } = await env();
    const pin = "touch -d '2026-01-01 00:00:00' calc.py";
    const test = `${testCommand} test_calc.py::test_add`;
    // Run the failing test, fix the bug with a same-size edit, pin the mtime back, run it again.
    const r = await call('shell', { command: `${pin}; ${test}; sed -i 's/a - b/a + b/' calc.py; ${pin}; ${test}` });
    expect(r.output).toMatch(/1 failed[\s\S]*1 passed/); // first run fails, the run after the edit passes
    expect(r.isError).toBe(false); // exit code of the last (passing) run
  });

  it('reads ranges, searches, and runs single tests', async () => {
    const { call, sha } = await env();
    const r = await call('read_file', { path: 'test_calc.py', start_line: 4, end_line: 5 });
    expect(r.output).toBe('    4| def test_add():\n    5|     assert add(2, 3) == 5\n[lines 4-5 of 10; read more with start_line=6]');
    expect(r.sha).toBe(sha); // read-only: no new snapshot
    expect((await call('search', { pattern: 'def (add|multiply)' })).output).toBe('calc.py:1:def add(a, b):\ncalc.py:5:def multiply(a, b):');
    expect((await call('search', { pattern: 'zzz' })).output).toBe('no matches');
    const t = await call('run_tests', { target: 'test_calc.py::test_multiply' });
    expect(t.isError).toBe(false);
    expect(t.output).toMatch(/^exit code 0/);
  });
});
