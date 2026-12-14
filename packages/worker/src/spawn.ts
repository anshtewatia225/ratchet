// Spawns worker processes (used by tests, the chaos harness, benchmarks and the dev script).
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MAIN = path.join(REPO_ROOT, 'packages', 'worker', 'src', 'main.ts');

export interface WorkerProcess {
  id: string;
  proc: ChildProcess;
  lines: string[];
  exited: Promise<number | null>;
  /** Hard kill (SIGKILL on POSIX, TerminateProcess on Windows). */
  kill(): void;
  /** Graceful stop (SIGTERM). */
  stop(): void;
  waitFor(re: RegExp, timeoutMs?: number): Promise<string>;
}

export function spawnWorker(opts: {
  id: string;
  databaseUrl: string;
  env?: Record<string, string | number | undefined>;
  onLine?: (line: string) => void;
  inheritOutput?: boolean;
}): WorkerProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: opts.databaseUrl, WORKER_ID: opts.id };
  for (const [k, v] of Object.entries(opts.env ?? {})) if (v !== undefined) env[k] = String(v);
  const proc = spawn(process.execPath, ['--import', 'tsx', MAIN], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const lines: string[] = [];
  const waiters: { re: RegExp; resolve: (l: string) => void }[] = [];
  const onData = (buf: Buffer) => {
    for (const line of buf.toString().split(/\r?\n/)) {
      if (!line) continue;
      lines.push(line);
      opts.onLine?.(line);
      if (opts.inheritOutput) process.stdout.write(line + '\n');
      for (const w of [...waiters]) {
        if (w.re.test(line)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(line);
        }
      }
    }
  };
  proc.stdout!.on('data', onData);
  proc.stderr!.on('data', onData);
  const exited = new Promise<number | null>((r) => proc.on('exit', (code) => r(code)));
  return {
    id: opts.id,
    proc,
    lines,
    exited,
    kill: () => {
      if (proc.exitCode === null && !proc.killed) proc.kill('SIGKILL');
    },
    stop: () => {
      if (proc.exitCode === null) proc.kill('SIGTERM');
    },
    waitFor: (re, timeoutMs = 30_000) => {
      const hit = lines.find((l) => re.test(l));
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timeout waiting for ${re} in ${opts.id}:\n${lines.slice(-20).join('\n')}`)), timeoutMs);
        waiters.push({ re, resolve: (l) => (clearTimeout(t), resolve(l)) });
      });
    },
  };
}
