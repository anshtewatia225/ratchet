// Fault injection for chaos testing, wired through the executor's write hooks.
//  crash: hard-kills this process (SIGKILL / TerminateProcess) at a write boundary, either just
//         before a write (side effect done, not recorded) or just after (recorded, not continued).
//  pause: freezes the WHOLE process (event loop, heartbeats, everything) like a GC pause or
//         SIGSTOP, then lets it continue. If the pause outlasts the lease, another worker takes
//         over and this "zombie" must have its next write rejected by the epoch fence.
import { prng, type ExecutionHooks } from '@ratchet/core';

export interface FaultConfig {
  crashProbability?: number;
  pauseProbability?: number;
  pauseMs?: number;
  seed?: number;
  /** Deterministic: crash just before the Nth write of this process (1-based). */
  crashAtWrite?: number;
  /** Deterministic: freeze for pauseMs just before the Nth write of this process (1-based). */
  pauseAtWrite?: number;
  /**
   * Deterministic: crash just before the first write containing an event of this type, optionally
   * with this step name. Env form: "ToolCompleted" or "ToolCompleted:edit_file". Unlike
   * crashAtWrite, this does not break when the number of earlier writes changes.
   */
  crashBefore?: { type: string; stepName?: string };
}

export function parseCrashBefore(s: string | undefined): FaultConfig['crashBefore'] {
  if (!s) return undefined;
  const [type, stepName] = s.split(':');
  return type ? { type, ...(stepName ? { stepName } : {}) } : undefined;
}

export function hardKill(): never {
  process.kill(process.pid, 'SIGKILL');
  // Not reached on any platform; keeps the type checker honest.
  throw new Error('unreachable');
}

export function freezeProcess(ms: number): void {
  // Atomics.wait blocks the thread synchronously: no timers, no I/O callbacks, no heartbeats.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function faultHooks(
  cfg: FaultConfig,
  actions: { crash?: () => void; pause?: (ms: number) => void; log?: (msg: string) => void } = {},
): ExecutionHooks | undefined {
  const crashP = cfg.crashProbability ?? 0;
  const pauseP = cfg.pauseProbability ?? 0;
  if (crashP <= 0 && pauseP <= 0 && !cfg.crashAtWrite && !cfg.pauseAtWrite && !cfg.crashBefore) return undefined;
  const rand = prng(cfg.seed ?? process.pid);
  const crash = actions.crash ?? hardKill;
  const pause = actions.pause ?? freezeProcess;
  let writes = 0;
  return {
    beforeAppend: ({ runId, events }) => {
      writes++;
      const cb = cfg.crashBefore;
      if (cb && events.some((e) => e.type === cb.type && (!cb.stepName || e.stepName === cb.stepName))) {
        actions.log?.(`fault: crash before writing ${cb.type}${cb.stepName ? ` (${cb.stepName})` : ''} for ${runId}`);
        crash();
      }
      if (writes === cfg.crashAtWrite) {
        actions.log?.(`fault: crash at write ${writes} (${events[0]?.type}) for ${runId}`);
        crash();
      }
      if (writes === cfg.pauseAtWrite) {
        actions.log?.(`fault: pausing ${cfg.pauseMs ?? 5000}ms at write ${writes} (${events[0]?.type}) for ${runId}`);
        pause(cfg.pauseMs ?? 5000);
      }
      if (rand() < crashP / 2) {
        actions.log?.(`fault: crash before writing ${events[0]?.type} for ${runId}`);
        crash();
      }
      if (rand() < pauseP) {
        actions.log?.(`fault: pausing ${cfg.pauseMs ?? 5000}ms before writing ${events[0]?.type} for ${runId}`);
        pause(cfg.pauseMs ?? 5000);
      }
    },
    afterAppend: ({ runId, events }) => {
      if (rand() < crashP / 2) {
        actions.log?.(`fault: crash after writing ${events[0]?.type} for ${runId}`);
        crash();
      }
    },
  };
}
