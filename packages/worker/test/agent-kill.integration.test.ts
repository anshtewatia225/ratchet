// Roadmap 2.1 "done": a worker is hard-killed mid-edit; the resumed run continues from the last
// journaled snapshot SHA with no lost or duplicated edits. Real processes, real Postgres, real git
// and pytest; the LLM is the scripted mock.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { findTestPython, practiceTask, type AgentResult } from '@ratchet/agent';
import { Sandbox } from '@ratchet/sandbox';
import { freshStore } from '../../store-pg/test/helpers.ts';
import { spawnWorker, type WorkerProcess } from '../src/spawn.ts';

const python = findTestPython();
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ratchet-kill-'));
const procs: WorkerProcess[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill();
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe.skipIf(!python)('coding agent across worker processes', () => {
  it('worker killed after a tool changed files but before its result was journaled: another worker finishes, no duplicated edit', async () => {
    const { store, url, cleanup } = await freshStore();
    try {
      const sandboxRoot = path.join(tmp, 'sandboxes'); // shared by both workers
      const base = { LEASE_MS: 1500, HEARTBEAT_MS: 300, POLL_MS: 200, LOG: 'pretty', RATCHET_SANDBOX_ROOT: sandboxRoot };
      const a = spawnWorker({ id: 'A', databaseUrl: url, env: { ...base, RATCHET_FAULT_CRASH_BEFORE: 'ToolCompleted:shell' } });
      procs.push(a);
      await a.waitFor(/worker started/);

      const task = await practiceTask(path.join(tmp, 'origin'), python!);
      await store.createRun({
        id: 'k1',
        workflow: 'coding-agent',
        workflowVersion: 1,
        input: { task, model: 'mock-small', provider: 'mock', scenario: 'practice.fix' },
      });
      await a.waitFor(/fault: crash before writing ToolCompleted \(shell\)/, 60_000);
      await a.exited;

      // The shell tool's side effect is on disk, but its result is not in the journal.
      const wt = new Sandbox(sandboxRoot).worktreeDir('k1');
      expect(readFileSync(path.join(wt, 'NOTES.md'), 'utf8')).toBe('- fixed add()\n');
      const before = await store.loadEvents('k1');
      expect(before.filter((e) => e.type === 'ToolCompleted').map((e) => e.stepName)).toEqual([
        'list_dir',
        'read_file',
        'run_tests',
        'edit_file',
      ]);

      const b = spawnWorker({ id: 'B', databaseUrl: url, env: base });
      procs.push(b);
      const t0 = Date.now();
      let run = await store.getRun('k1');
      while (run && !['completed', 'failed', 'cancelled'].includes(run.status) && Date.now() - t0 < 90_000) {
        await new Promise((r) => setTimeout(r, 200));
        run = await store.getRun('k1');
      }
      expect(run!.status).toBe('completed');
      expect(run!.leaseEpoch).toBe(2);

      const r = run!.result as AgentResult;
      expect(r.testsPassed).toBe(true);
      expect(r.diff).toContain('+    return a + b');
      expect(r.diff.match(/fixed add\(\)/g)).toHaveLength(1);
      expect(readFileSync(path.join(wt, 'NOTES.md'), 'utf8')).toBe('- fixed add()\n');

      const events = await store.loadEvents('k1');
      const llm = events.filter((e) => e.type === 'LlmCompleted');
      expect(new Set(llm.map((e) => e.stepId)).size).toBe(llm.length); // no LLM turn completed twice
      expect(llm.length).toBe(7);
      const toolsDone = events.filter((e) => e.type === 'ToolCompleted').map((e) => e.stepName);
      expect(toolsDone).toEqual(['list_dir', 'read_file', 'run_tests', 'edit_file', 'shell', 'run_tests']);
    } finally {
      await cleanup();
    }
  });
});
