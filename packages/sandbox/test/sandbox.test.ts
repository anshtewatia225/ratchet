import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LocalRunner, OutputBuffer, Sandbox, SandboxPathError, git } from '../src/index.ts';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'ratchet-sbx-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function makeRepo(files: Record<string, string>): Promise<{ dir: string; sha: string }> {
  const dir = mkdtempSync(path.join(tmp, 'src-'));
  await git(dir, ['init', '--quiet']);
  for (const [f, c] of Object.entries(files)) writeFileSync(path.join(dir, f), c);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '--quiet', '-m', 'init']);
  return { dir, sha: (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim() };
}

describe('LocalRunner', () => {
  const runner = new LocalRunner();

  it('runs bash and captures output and exit code', async () => {
    const r = await runner.run('echo hello; echo oops >&2; exit 3', { cwd: tmp });
    expect(r.exitCode).toBe(3);
    expect(r.output).toContain('hello');
    expect(r.output).toContain('oops');
    expect(r.timedOut).toBe(false);
  });

  it('times out and kills the whole process tree', async () => {
    const t0 = Date.now();
    // A backgrounded child that would outlive bash if only bash were killed. If it survives, it
    // writes the marker file 2 s later.
    const marker = path.join(tmp, 'leaked.txt');
    const r = await runner.run('(sleep 2; echo leaked > leaked.txt) & sleep 30; echo never', { cwd: tmp, timeoutMs: 800 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(r.output).not.toContain('never');
    // The bug this guards against is waiting out the full 30 s sleep. The kill itself takes ~2 s on a
    // Windows laptop (it starts bash and taskkill) and more under load, so leave wide headroom.
    expect(Date.now() - t0).toBeLessThan(15_000);
    await new Promise((res) => setTimeout(res, 3000));
    expect(existsSync(marker), 'a child process survived the kill').toBe(false);
  });

  it('truncates long output in the middle', async () => {
    const r = await runner.run('for i in $(seq 1 5000); do echo line$i; done', { cwd: tmp, maxOutputChars: 2000 });
    expect(r.truncated).toBe(true);
    expect(r.output).toContain('line1\n');
    expect(r.output).toContain('line5000');
    expect(r.output).toMatch(/characters truncated/);
    expect(r.output.length).toBeLessThan(2200);
  });

  it('OutputBuffer keeps everything when under the limit', () => {
    const b = new OutputBuffer(100);
    b.push('abc');
    b.push('def');
    expect(b.toString()).toBe('abcdef');
    expect(b.truncated).toBe(false);
  });
});

describe('Sandbox', () => {
  it('creates a worktree at the base commit and snapshots changes', async () => {
    const repo = await makeRepo({ 'a.txt': 'one\n' });
    const sb = new Sandbox(path.join(tmp, 'sb1'));
    const base = await sb.prepareBase({ source: repo.dir, commit: repo.sha });
    expect(base).toBe(repo.sha);

    const wt = await sb.ensureAt('run-1', repo.dir, base);
    expect(readFileSync(path.join(wt, 'a.txt'), 'utf8')).toBe('one\n');

    // No change → same SHA.
    expect(await sb.snapshot('run-1', 'noop')).toBe(base);

    writeFileSync(path.join(wt, 'a.txt'), 'two\n');
    writeFileSync(path.join(wt, 'new.txt'), 'new\n');
    const s1 = await sb.snapshot('run-1', 'edit');
    expect(s1).not.toBe(base);
    const diff = await sb.diff('run-1', base, s1);
    expect(diff).toContain('+two');
    expect(diff).toContain('new.txt');
  });

  it('ensureAt discards changes that were never snapshotted (crash after a side effect)', async () => {
    const repo = await makeRepo({ 'log.txt': 'start\n' });
    const sb = new Sandbox(path.join(tmp, 'sb2'));
    const base = await sb.prepareBase({ source: repo.dir, commit: repo.sha });
    const wt = await sb.ensureAt('run-2', repo.dir, base);

    // A tool appended a line and the process died before its result was recorded.
    writeFileSync(path.join(wt, 'log.txt'), 'start\nappended\n');
    writeFileSync(path.join(wt, 'stray.txt'), 'stray\n');

    await sb.ensureAt('run-2', repo.dir, base);
    expect(readFileSync(path.join(wt, 'log.txt'), 'utf8')).toBe('start\n');
    expect(existsSync(path.join(wt, 'stray.txt'))).toBe(false);
  });

  it('ensureAt moves the worktree to an older snapshot, and a new run id gets its own worktree at any SHA', async () => {
    const repo = await makeRepo({ 'f.txt': 'v0\n' });
    const sb = new Sandbox(path.join(tmp, 'sb3'));
    const base = await sb.prepareBase({ source: repo.dir, commit: repo.sha });
    const wt = await sb.ensureAt('run-3', repo.dir, base);
    writeFileSync(path.join(wt, 'f.txt'), 'v1\n');
    const s1 = await sb.snapshot('run-3', 'v1');
    writeFileSync(path.join(wt, 'f.txt'), 'v2\n');
    await sb.snapshot('run-3', 'v2');

    await sb.ensureAt('run-3', repo.dir, s1);
    expect(readFileSync(path.join(wt, 'f.txt'), 'utf8')).toBe('v1\n');

    // A fork: different run, starts from s1 (a commit that only ever existed in run-3's worktree).
    const forkWt = await sb.ensureAt('run-3-fork', repo.dir, s1);
    expect(forkWt).not.toBe(wt);
    expect(readFileSync(path.join(forkWt, 'f.txt'), 'utf8')).toBe('v1\n');
  });

  it('keeps caches out of snapshots', async () => {
    const repo = await makeRepo({ 'm.py': 'x = 1\n' });
    const sb = new Sandbox(path.join(tmp, 'sb4'));
    const base = await sb.prepareBase({ source: repo.dir, commit: repo.sha });
    const wt = await sb.ensureAt('run-4', repo.dir, base);
    const cache = path.join(wt, '__pycache__');
    await new LocalRunner().run('mkdir -p __pycache__ .pytest_cache && echo x > __pycache__/m.pyc', { cwd: wt });
    expect(existsSync(cache)).toBe(true);
    expect(await sb.snapshot('run-4', 'tests ran')).toBe(base);
  });

  it('refuses paths outside the worktree', () => {
    const wt = path.join(tmp, 'wt');
    expect(Sandbox.resolveInside(wt, 'src/a.py')).toBe(path.join(wt, 'src', 'a.py'));
    expect(Sandbox.resolveInside(wt, './a.py')).toBe(path.join(wt, 'a.py'));
    for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'C:/Windows/x', '.git/config', '.git']) {
      expect(() => Sandbox.resolveInside(wt, bad), bad).toThrow(SandboxPathError);
    }
  });
});
