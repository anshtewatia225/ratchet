// Everything OS-specific in the sandbox lives here, so moving between Windows (development) and
// Linux (evaluation) means checking one file. Commands always run in bash on both: Git Bash on
// Windows, the system bash on Linux.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const isWindows = process.platform === 'win32';
let shellSeq = 0;

let cachedBash: string | undefined;

/**
 * Path to bash. On Windows this must be Git Bash, never C:\Windows\System32\bash.exe (that is WSL).
 * Override with RATCHET_BASH.
 */
export function bashPath(): string {
  if (cachedBash) return cachedBash;
  const candidates = isWindows
    ? [
        process.env.RATCHET_BASH,
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'PortableGit', 'bin', 'bash.exe'),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'),
        'C:\\Program Files\\Git\\bin\\bash.exe',
        gitBashFromGitOnPath(),
      ]
    : [process.env.RATCHET_BASH, '/bin/bash', '/usr/bin/bash'];
  const found = candidates.find((c): c is string => !!c && existsSync(c));
  if (!found) {
    throw new Error(
      isWindows
        ? 'bash not found: install Git for Windows (or Portable Git) or set RATCHET_BASH to Git Bash'
        : 'bash not found: set RATCHET_BASH',
    );
  }
  cachedBash = found;
  return found;
}

/** <git install>/cmd/git.exe → <git install>/bin/bash.exe */
function gitBashFromGitOnPath(): string | undefined {
  const r = spawnSync('where', ['git'], { encoding: 'utf8' });
  const git = r.stdout?.split(/\r?\n/).find((l) => l.toLowerCase().endsWith('git.exe'));
  return git ? path.join(path.dirname(path.dirname(git)), 'bin', 'bash.exe') : undefined;
}

export interface ShellProcess {
  child: ChildProcess;
  /** Kill the command and everything it started (a test run may spawn many processes). */
  kill(): void;
}

/**
 * Start `command` in bash so that the whole process tree can be killed later.
 *
 * POSIX: bash leads its own process group (detached), and kill() signals the group.
 *
 * Windows (Git Bash): Windows process trees don't work here. Git Bash emulates fork, so a process
 * bash starts can report a parent outside bash's tree, and `taskkill /T` misses it (verified: a
 * backgrounded `sleep` survived taskkill and kept the output pipe open). Instead the command runs
 * as a job-controlled background group inside bash (`set -m`). Its group id is reported on fd 3,
 * and kill() runs `kill -9 -- -<group>` through bash, which reaches every process in the group.
 */
export function startShell(command: string, opts: { cwd: string; env: NodeJS.ProcessEnv }): ShellProcess {
  if (!isWindows) {
    const child = spawn(bashPath(), ['-c', command], { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    return {
      child,
      kill: () => {
        if (child.pid === undefined || child.exitCode !== null) return;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      },
    };
  }

  // The group id goes through a temp file: Git Bash does not see extra pipes Node passes on fd 3+.
  // The newline before ')' keeps a trailing comment in `command` from swallowing the paren.
  const groupFile = path.join(os.tmpdir(), `ratchet-pg-${process.pid}-${++shellSeq}.txt`);
  const wrapper = `set -m\n( ${command}\n) & echo $! > '${toBashPath(groupFile)}'; { wait $!; } 2>/dev/null`;
  const child = spawn(bashPath(), ['-c', wrapper], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const cleanup = () => rmSync(groupFile, { force: true });
  child.on('close', cleanup);
  return {
    child,
    kill: () => {
      if (child.pid === undefined || child.exitCode !== null) return;
      let group = '';
      try {
        group = readFileSync(groupFile, 'utf8').trim();
      } catch {
        // killed before the group started: taskkill below covers bash itself
      }
      if (/^\d+$/.test(group)) {
        spawnSync(bashPath(), ['-c', `kill -9 -- -${group} 2>/dev/null`], { windowsHide: true });
      }
      // Backstop for anything outside the group (or if it was killed before reporting the group).
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    },
  };
}

/** A path usable inside a bash command string on this OS (Git Bash accepts C:/x/y). */
export function toBashPath(p: string): string {
  return isWindows ? p.replaceAll('\\', '/') : p;
}
