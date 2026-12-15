// pnpm agent:kill-live --model <id> [--task shop-discount] [--provider openrouter] [--out .data/kill-live]
// Kill-and-resume with a live model, real worker processes, real Postgres, git and pytest.
//   Scenario 1: worker A is hard-killed after an edit_file call changed the file on disk but before
//     its result was journaled. Worker B takes over.
//   Scenario 2: worker A is hard-killed from outside while an LLM request is in flight (after at least
//     three completed turns). Worker B takes over.
// Checks, from the journal: no completed LLM turn is requested again, only the in-flight request is
// repeated, no edit is applied twice, and the resumed run is graded with the task's hidden tests.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { StoredEvent } from '@ratchet/core';
import { REPO_ROOT, addHiddenTests, createSuiteTask, findTestPython, pytestCommand, suiteTask, type AgentResult } from '@ratchet/agent';
import { LocalRunner, Sandbox, git } from '@ratchet/sandbox';
import { PgStore } from '../packages/store-pg/src/index.ts';
import { spawnWorker, type WorkerProcess } from '../packages/worker/src/spawn.ts';
import { startEmbeddedPg } from './embedded-pg.ts';

if (existsSync(path.join(REPO_ROOT, '.env'))) process.loadEnvFile(path.join(REPO_ROOT, '.env'));

const { values } = parseArgs({
  options: {
    provider: { type: 'string', default: 'openrouter' },
    model: { type: 'string' },
    task: { type: 'string', default: 'shop-discount' },
    out: { type: 'string', default: '.data/kill-live' },
  },
});
if (!values.model) throw new Error('Pass --model');
if (values.provider === 'openrouter' && !process.env.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY is not set (.env)');
const python = findTestPython();
if (!python) throw new Error('No Python with pytest (.data/pyenv)');

const out = path.resolve(REPO_ROOT, values.out);
mkdirSync(out, { recursive: true });
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ratchet-kill-live-'));
const sandboxRoot = path.join(tmp, 'sandboxes'); // shared by both workers, as on one machine
const pgh = await startEmbeddedPg({ dir: '.data/pg-kill-live', port: 54333, database: 'ratchet', fresh: true });
const store = await PgStore.connect({ connectionString: pgh.url, max: 10 });
const procs: WorkerProcess[] = [];
const workerEnv = {
  LEASE_MS: 3000,
  HEARTBEAT_MS: 500,
  POLL_MS: 200,
  LOG: 'pretty',
  RATCHET_SANDBOX_ROOT: sandboxRoot,
  RATCHET_LLM_BACKOFF_MS: 2000,
  RATCHET_LLM_MAX_ATTEMPTS: 8,
};
const t = suiteTask(values.task);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TERMINAL = ['completed', 'failed', 'cancelled'];

function start(id: string, extra: Record<string, string> = {}): WorkerProcess {
  const w = spawnWorker({ id, databaseUrl: pgh.url, env: { ...workerEnv, ...extra } });
  procs.push(w);
  return w;
}

async function waitUntil<T>(f: () => Promise<T | null | undefined | false>, timeoutMs: number, what: string): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

const llmStarts = (ev: StoredEvent[]) => ev.filter((e) => e.type === 'StepStarted' && e.stepKind === 'llm');
const llmDone = (ev: StoredEvent[]) => ev.filter((e) => e.type === 'LlmCompleted');

/** Facts about a resumed run, from its journal and its final worktree. */
async function analyse(runId: string, killedAtSeq: number) {
  const run = (await store.getRun(runId))!;
  const ev = await store.loadEvents(runId);
  const before = ev.filter((e) => e.seq <= killedAtSeq);
  const after = ev.filter((e) => e.seq > killedAtSeq);
  const doneBefore = new Set(llmDone(before).map((e) => e.stepId));
  const done = llmDone(ev);
  const restartedTurns = llmStarts(after)
    .filter((e) => (e.payload as { attempt: number }).attempt > 1)
    .map((e) => e.stepName);
  const res: Record<string, unknown> = {
    runId,
    status: run.status,
    leaseEpoch: run.leaseEpoch,
    llmTurnsBeforeKill: doneBefore.size,
    llmTurnsAfterKill: llmDone(after).length,
    // The checks:
    noLlmTurnCompletedTwice: new Set(done.map((e) => e.stepId)).size === done.length,
    noCompletedTurnRequestedAgain: llmStarts(after).every((e) => !doneBefore.has(e.stepId)),
    llmRequestsRepeated: restartedTurns,
    toolStepsCompletedTwice: (() => {
      const ids = ev.filter((e) => e.type === 'ToolCompleted').map((e) => e.stepId);
      return ids.filter((id, i) => ids.indexOf(id) !== i);
    })(),
  };
  if (run.status === 'completed') {
    const r = run.result as AgentResult;
    const sb = new Sandbox(sandboxRoot);
    const wt = sb.worktreeDir(runId);
    addHiddenTests(t, wt);
    const g = await new LocalRunner().run(pytestCommand(python!), {
      cwd: wt,
      timeoutMs: 120_000,
      maxOutputChars: 3000,
    });
    Object.assign(res, { stopReason: r.stopReason, turns: r.turns, resolved: g.exitCode === 0, diff: r.diff });
  } else {
    res.error = run.error;
  }
  writeFileSync(path.join(out, `${runId}.events.json`), JSON.stringify(ev, null, 1));
  return res;
}

async function newRun(id: string) {
  const task = await createSuiteTask(t, path.join(tmp, `origin-${id}`), python!);
  await store.createRun({
    id,
    workflow: 'coding-agent',
    workflowVersion: 1,
    input: { task, model: values.model, provider: values.provider, maxTurns: 25, maxCostUsd: 0.05 },
  });
}

async function finishWithB(runId: string): Promise<void> {
  const b = start(`B-${runId}`);
  await waitUntil(async () => TERMINAL.includes((await store.getRun(runId))!.status), 900_000, `${runId} to finish`);
  b.stop();
  await b.exited;
}

const report: Record<string, unknown> = { model: values.model, task: t.id };
try {
  // Scenario 1: crash between an edit on disk and its journal entry.
  {
    const id = 'kill-edit';
    await newRun(id);
    const a = start('A-edit', { RATCHET_FAULT_CRASH_BEFORE: 'ToolCompleted:edit_file' });
    const outcome = await Promise.race([
      a.exited.then(() => 'crashed' as const),
      waitUntil(async () => TERMINAL.includes((await store.getRun(id))!.status), 900_000, 'scenario 1').then(() => 'finished' as const),
    ]);
    if (outcome === 'finished') {
      report.scenario1 = { skipped: 'the run finished without an edit_file call, so the fault never fired' };
      a.stop();
    } else {
      const ev = await store.loadEvents(id);
      const killedAtSeq = ev.at(-1)!.seq;
      const wt = new Sandbox(sandboxRoot).worktreeDir(id);
      const lastCall = (llmDone(ev).at(-1)!.payload as { response: { toolCalls: { name: string; arguments: unknown }[] } }).response.toolCalls.find(
        (c) => c.name === 'edit_file',
      );
      // The sandbox commits a snapshot after each tool call and before the result is journaled, so
      // the crashed edit shows up as a worktree HEAD that no journaled tool result mentions.
      const edit = lastCall?.arguments as { path?: string; new_str?: string } | undefined;
      const fileHasEdit = !!edit?.path && !!edit.new_str && readFileSync(path.join(wt, edit.path), 'utf8').includes(edit.new_str);
      const head = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
      const journaledShas = ev
        .filter((e) => e.type === 'ToolCompleted')
        .map((e) => (e.payload as { result?: { sha?: string } }).result?.sha);
      const onDisk = { fileHasEdit, headCommitNotInJournal: !journaledShas.includes(head) };
      await finishWithB(id);
      report.scenario1 = {
        killed: 'before writing ToolCompleted(edit_file)',
        editOnDiskButNotJournaled: onDisk,
        theEdit: lastCall?.arguments,
        ...(await analyse(id, killedAtSeq)),
      };
    }
  }

  // Scenario 2: external hard kill while an LLM request is in flight.
  {
    const id = 'kill-llm';
    await newRun(id);
    const a = start('A-llm');
    const inFlight = await waitUntil(
      async () => {
        const ev = await store.loadEvents(id);
        const starts = llmStarts(ev);
        const done = llmDone(ev);
        if (done.length >= 3 && starts.length > done.length) return { turn: starts.at(-1)!.stepName, seq: ev.at(-1)!.seq };
        if (TERMINAL.includes((await store.getRun(id))!.status)) return { turn: null, seq: -1 };
        return null;
      },
      900_000,
      'an LLM request in flight after 3 turns',
    );
    if (!inFlight.turn) {
      report.scenario2 = { skipped: 'the run finished before a fourth LLM request' };
      a.stop();
    } else {
      a.kill();
      await a.exited;
      const ev = await store.loadEvents(id);
      const killedAtSeq = ev.at(-1)!.seq;
      await finishWithB(id);
      report.scenario2 = { killed: `externally (SIGKILL) during the request for ${inFlight.turn}`, ...(await analyse(id, killedAtSeq)) };
    }
  }
} finally {
  for (const p of procs) p.kill();
  writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  await store.close();
  await pgh.stop();
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(0);
