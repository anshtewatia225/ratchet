// Git-snapshot sandboxes. Each run gets its own git worktree of a cached base clone. After every
// tool call the worktree is committed, and the commit SHA goes into the tool's journaled result.
// Before every live tool call the worktree is reset to the SHA the workflow expects. So:
//  - a crash after a tool changed files but before its result was journaled leaves nothing behind:
//    the re-executed call starts from the same SHA and does the same change once;
//  - a fork from step N starts from the SHA recorded at step N;
//  - a run can resume on a different worker that shares the sandbox root.
// Limitation: workers must share the sandbox root (one machine or a shared disk). Making snapshots
// portable across machines (push to a shared remote, or journal patches) is future work.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** Files tests and tools create that must never end up in a snapshot or the final diff. */
const EXCLUDES = ['__pycache__/', '*.pyc', '.pytest_cache/', '.mypy_cache/', '.tox/', '*.egg-info/', 'node_modules/'];

// Fixed identity and line-ending settings: snapshots must not depend on the machine's git config.
const GIT_CONFIG = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.longpaths=true',
  '-c', 'user.name=ratchet',
  '-c', 'user.email=ratchet@localhost',
  '-c', 'commit.gpgsign=false',
  '-c', 'advice.detachedHead=false',
];

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly stderr: string,
  ) {
    super(`git ${args.join(' ')} failed: ${stderr.trim().slice(0, 500)}`);
  }
}

export async function git(cwd: string, args: string[], opts: { allowFail?: boolean } = {}): Promise<{ stdout: string; code: number }> {
  try {
    const r = await exec(process.env.RATCHET_GIT ?? 'git', [...GIT_CONFIG, ...args], {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: r.stdout, code: 0 };
  } catch (e) {
    const err = e as { code?: number | string; stderr?: string; stdout?: string };
    if (opts.allowFail && typeof err.code === 'number') return { stdout: err.stdout ?? '', code: err.code };
    throw new GitError(args, err.stderr ?? String(e));
  }
}

/** Serializes git operations on one base repository within this process (worktree add/prune). */
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => {}));
  return next;
}

export interface RepoSpec {
  /** A git URL or a local path to a repository. */
  source: string;
  /** The commit the task starts from. */
  commit: string;
}

export class Sandbox {
  constructor(readonly root: string) {}

  baseDir(source: string): string {
    const name = path.basename(source).replace(/\.git$/, '').replace(/[^\w.-]/g, '_') || 'repo';
    return path.join(this.root, 'repos', `${name}-${createHash('sha256').update(source).digest('hex').slice(0, 10)}`);
  }

  worktreeDir(runId: string): string {
    return path.join(this.root, 'worktrees', runId.replace(/[^\w.-]/g, '_'));
  }

  /** Clone the source once (cached) and make sure the commit is present. Returns the full SHA. */
  async prepareBase(repo: RepoSpec): Promise<string> {
    const dir = this.baseDir(repo.source);
    return withLock(dir, async () => {
      if (!existsSync(path.join(dir, 'HEAD')) && !existsSync(path.join(dir, '.git'))) {
        mkdirSync(path.dirname(dir), { recursive: true });
        await git(this.root, ['clone', '--quiet', '--no-checkout', repo.source, dir]);
        this.writeExcludes(dir);
      }
      let found = await git(dir, ['rev-parse', '--verify', '--quiet', `${repo.commit}^{commit}`], { allowFail: true });
      if (found.code !== 0) {
        await git(dir, ['fetch', '--quiet', 'origin', repo.commit]);
        found = await git(dir, ['rev-parse', '--verify', `${repo.commit}^{commit}`]);
      }
      return found.stdout.trim();
    });
  }

  private writeExcludes(dir: string): void {
    const gitDir = existsSync(path.join(dir, '.git')) ? path.join(dir, '.git') : dir;
    const file = path.join(gitDir, 'info', 'exclude');
    mkdirSync(path.dirname(file), { recursive: true });
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const missing = EXCLUDES.filter((e) => !current.split(/\r?\n/).includes(e));
    if (missing.length) writeFileSync(file, `${current.trimEnd()}\n${missing.join('\n')}\n`);
  }

  /**
   * Make the run's worktree exist and match `sha` exactly (tracked files at sha, no untracked
   * files except ignored caches). Creates it if this machine has never seen the run (fork, or a
   * resume on another worker that shares the sandbox root).
   */
  async ensureAt(runId: string, source: string, sha: string): Promise<string> {
    const base = this.baseDir(source);
    const wt = this.worktreeDir(runId);
    if (!existsSync(path.join(wt, '.git'))) {
      await withLock(base, async () => {
        await git(base, ['worktree', 'prune']);
        mkdirSync(path.dirname(wt), { recursive: true });
        await git(base, ['worktree', 'add', '--quiet', '--force', '--detach', wt, sha]);
      });
      return wt;
    }
    const head = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
    const dirty = (await git(wt, ['status', '--porcelain'])).stdout.trim() !== '';
    if (head !== sha || dirty) {
      await git(wt, ['reset', '--quiet', '--hard', sha]);
      await git(wt, ['clean', '--quiet', '-fd']);
    }
    return wt;
  }

  /** Commit whatever changed in the worktree. Returns the new HEAD (unchanged if nothing changed). */
  async snapshot(runId: string, message: string): Promise<string> {
    const wt = this.worktreeDir(runId);
    await git(wt, ['add', '-A']);
    const changed = (await git(wt, ['diff', '--cached', '--quiet'], { allowFail: true })).code !== 0;
    if (changed) await git(wt, ['commit', '--quiet', '--no-verify', '-m', message]);
    return (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
  }

  async diff(runId: string, from: string, to: string): Promise<string> {
    return (await git(this.worktreeDir(runId), ['diff', '--no-color', '--no-ext-diff', from, to])).stdout;
  }

  async remove(runId: string, source: string): Promise<void> {
    const base = this.baseDir(source);
    await withLock(base, () => git(base, ['worktree', 'remove', '--force', this.worktreeDir(runId)], { allowFail: true }));
  }

  /** Resolve a path given by the model inside the worktree, refusing escapes and the .git dir. */
  static resolveInside(worktree: string, p: string): string {
    const rel = p.replaceAll('\\', '/').replace(/^\.\//, '');
    if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) throw new SandboxPathError(p, 'absolute paths are not allowed; use a path relative to the repository root');
    const full = path.resolve(worktree, rel);
    const r = path.relative(worktree, full);
    if (r.startsWith('..') || path.isAbsolute(r)) throw new SandboxPathError(p, 'path leaves the repository');
    if (r === '.git' || r.startsWith(`.git${path.sep}`)) throw new SandboxPathError(p, 'the .git directory is off limits');
    return full;
  }
}

export class SandboxPathError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`${path}: ${reason}`);
  }
}
