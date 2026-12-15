// Every suite task is fair: the visible tests pass at the start (the agent must reproduce the issue
// itself), the hidden tests fail on the original code, and the reference fix makes all of them pass.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LocalRunner } from '@ratchet/sandbox';
import { SUITE_TASKS, addHiddenTests, applyReferenceFix, createSuiteTask, findTestPython } from '../src/index.ts';

const python = findTestPython();
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ratchet-suite-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe.skipIf(!python)('suite tasks', () => {
  const runner = new LocalRunner();
  for (const t of SUITE_TASKS) {
    it(`${t.id}: visible tests pass, hidden tests fail, reference fix passes all`, async () => {
      const dir = path.join(tmp, t.id);
      const task = await createSuiteTask(t, dir, python!);
      const run = () => runner.run(task.testCommand, { cwd: dir, timeoutMs: 60_000, maxOutputChars: 4000 });

      const visible = await run();
      expect(visible.exitCode, visible.output).toBe(0);

      addHiddenTests(t, dir);
      const before = await run();
      expect(before.exitCode, before.output).not.toBe(0);

      applyReferenceFix(t, dir);
      const after = await run();
      expect(after.exitCode, after.output).toBe(0);
    });
  }
});
