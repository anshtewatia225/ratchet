// A small practice task (a Python repo with a bug and failing tests), a scripted mock "agent" that
// solves it, and helpers to find a Python with pytest. Used by tests and demos; real tasks come
// from SWE-bench.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scripted, type Scenario } from '@ratchet/llm';
import { git, toBashPath } from '@ratchet/sandbox';
import type { AgentTask } from './workflow.ts';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export const PRACTICE_FILES: Record<string, string> = {
  'calc.py': `def add(a, b):
    return a - b


def multiply(a, b):
    return a * b
`,
  'test_calc.py': `from calc import add, multiply


def test_add():
    assert add(2, 3) == 5


def test_multiply():
    assert multiply(2, 3) == 6
`,
  'README.md': '# calc\n\nA tiny calculator.\n',
};

export const PRACTICE_PROBLEM = 'add() returns the wrong result: add(2, 3) returns -1 instead of 5.';

/**
 * A Python that has pytest: RATCHET_TEST_PYTHON, else the project venv (.data/pyenv, created with
 * `python -m venv .data/pyenv && .data/pyenv/<bin>/python -m pip install pytest`). Null if none.
 */
export function findTestPython(): string | null {
  if (process.env.RATCHET_TEST_PYTHON) return process.env.RATCHET_TEST_PYTHON;
  for (const rel of ['.data/pyenv/Scripts/python.exe', '.data/pyenv/bin/python']) {
    const p = path.join(REPO_ROOT, rel);
    if (existsSync(p)) return p;
  }
  return null;
}

export function pytestCommand(python: string): string {
  // No cache provider: keeps .pytest_cache out of the worktree.
  return `"${toBashPath(python)}" -m pytest -q -p no:cacheprovider`;
}

/** Creates the practice repo as a fresh git repository in `dir`. */
export async function createPracticeRepo(dir: string): Promise<{ repo: string; baseCommit: string }> {
  mkdirSync(dir, { recursive: true });
  await git(dir, ['init', '--quiet']);
  for (const [f, c] of Object.entries(PRACTICE_FILES)) writeFileSync(path.join(dir, f), c);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '--quiet', '-m', 'practice task']);
  return { repo: dir, baseCommit: (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim() };
}

export async function practiceTask(dir: string, python: string): Promise<AgentTask> {
  const { repo, baseCommit } = await createPracticeRepo(dir);
  return { id: 'practice-calc', repo, baseCommit, problem: PRACTICE_PROBLEM, testCommand: pytestCommand(python) };
}

/**
 * The scripted solution. Turn 4 appends a line to NOTES.md with the shell tool: if a crash made
 * that call run twice without the snapshot reset, the line would appear twice.
 */
export const practiceScenarios: Record<string, Scenario> = {
  'practice.fix': scripted([
    { text: 'Looking around.', toolCalls: [{ name: 'list_dir', arguments: {} }] },
    { text: 'Reading the code.', toolCalls: [{ name: 'read_file', arguments: { path: 'calc.py' } }] },
    { text: 'Reproducing.', toolCalls: [{ name: 'run_tests', arguments: {} }] },
    { text: 'Fixing add().', toolCalls: [{ name: 'edit_file', arguments: { path: 'calc.py', old_str: 'return a - b', new_str: 'return a + b' } }] },
    { text: 'Noting the fix.', toolCalls: [{ name: 'shell', arguments: { command: 'echo "- fixed add()" >> NOTES.md' } }] },
    { text: 'Verifying.', toolCalls: [{ name: 'run_tests', arguments: {} }] },
    { text: 'Done.', toolCalls: [{ name: 'finish', arguments: { summary: 'add() subtracted instead of adding; fixed it.' } }] },
  ]),
};
