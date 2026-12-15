// Command execution behind one interface. LocalRunner runs bash on this machine (development and
// tests). A DockerRunner (built in the Codespace, where Docker is available) will run the same
// command inside the task's container with the worktree mounted.
import { startShell } from './platform.ts';

export interface RunOptions {
  cwd: string;
  /** Default 120 s. */
  timeoutMs?: number;
  /** Output kept (head + tail). Default 20 000 characters. */
  maxOutputChars?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface CommandResult {
  /** null when the process was killed (timeout or abort). */
  exitCode: number | null;
  /** stdout and stderr interleaved in arrival order, truncated in the middle if too long. */
  output: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

/**
 * Environment every runner sets for commands. Python decides whether a cached .pyc is stale from
 * the source file's size and mtime in whole seconds. An agent edit that keeps the size the same
 * ("a - b" → "a + b") within the same second as the last test run makes Python run the OLD code:
 * the fixed tests still fail. Not writing bytecode caches removes that trap. (Found in CI on Linux,
 * where runs are fast enough to hit it; reproduced deterministically by pinning mtimes.)
 */
export const RUNNER_ENV: Record<string, string> = { PYTHONDONTWRITEBYTECODE: '1' };

export interface CommandRunner {
  readonly kind: string;
  run(command: string, opts: RunOptions): Promise<CommandResult>;
}

/** Keeps the first and last part of a long output, which is where errors and summaries are. */
export class OutputBuffer {
  private head = '';
  private tail = '';
  private dropped = 0;
  constructor(private readonly max: number) {}

  push(s: string): void {
    const half = Math.floor(this.max / 2);
    if (this.head.length < half) {
      const take = s.slice(0, half - this.head.length);
      this.head += take;
      s = s.slice(take.length);
    }
    if (!s) return;
    this.tail += s;
    if (this.tail.length > this.max - half) {
      const cut = this.tail.length - (this.max - half);
      this.dropped += cut;
      this.tail = this.tail.slice(cut);
    }
  }

  get truncated(): boolean {
    return this.dropped > 0;
  }

  toString(): string {
    return this.dropped > 0 ? `${this.head}\n… [${this.dropped} characters truncated] …\n${this.tail}` : this.head + this.tail;
  }
}

export class LocalRunner implements CommandRunner {
  readonly kind = 'local';

  run(command: string, opts: RunOptions): Promise<CommandResult> {
    const t0 = performance.now();
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const out = new OutputBuffer(opts.maxOutputChars ?? 20_000);
    return new Promise((resolve, reject) => {
      const shell = startShell(command, { cwd: opts.cwd, env: { ...process.env, ...RUNNER_ENV, ...opts.env } });
      const { child } = shell;
      const stdout = child.stdout!;
      const stderr = child.stderr!;
      let timedOut = false;
      let pipeGuard: NodeJS.Timeout | undefined;
      const kill = () => {
        shell.kill();
        // If something we couldn't kill still holds the output pipes, stop waiting for them.
        pipeGuard = setTimeout(() => {
          stdout.destroy();
          stderr.destroy();
        }, 3000);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      const onAbort = () => kill();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      stdout.setEncoding('utf8').on('data', (d: string) => out.push(d));
      stderr.setEncoding('utf8').on('data', (d: string) => out.push(d));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        clearTimeout(pipeGuard);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode: timedOut ? null : code,
          output: out.toString(),
          timedOut,
          truncated: out.truncated,
          durationMs: Math.round(performance.now() - t0),
        });
      });
    });
  }
}
