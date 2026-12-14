// Typed fetch helpers. Types come from @ratchet/core as type-only imports (no runtime code).
import type { RunOverrides, RunRecord, Signal, StoredEvent, WorkerInfo } from '@ratchet/core';

export type { RunRecord, Signal, StoredEvent, WorkerInfo };

export interface Stats {
  runs: number;
  byStatus: Record<string, number>;
  costUsd: number;
  llmCalls: number;
  pendingApprovals: number;
  workers: number;
}

export type Approval = Signal & { workflow?: string; rootRunId?: string; runStatus?: string };

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `${res.status}`);
  return data as T;
}

export const api = {
  stats: () => req<Stats>('GET', '/api/stats'),
  runs: () => req<RunRecord[]>('GET', '/api/runs?limit=50'),
  run: (id: string) => req<RunRecord>('GET', `/api/runs/${encodeURIComponent(id)}`),
  tree: (id: string) => req<RunRecord[]>('GET', `/api/runs/${encodeURIComponent(id)}/tree`),
  events: (id: string) => req<StoredEvent[]>('GET', `/api/runs/${encodeURIComponent(id)}/events`),
  approvals: () => req<Approval[]>('GET', '/api/approvals'),
  workers: () => req<WorkerInfo[]>('GET', '/api/workers'),
  start: (workflow: string, input: unknown) => req<RunRecord>('POST', '/api/runs', { workflow, input }),
  cancel: (id: string) => req<{ ok: boolean }>('POST', `/api/runs/${encodeURIComponent(id)}/cancel`),
  fork: (id: string, fromStepId: string, overrides?: RunOverrides) =>
    req<RunRecord>('POST', `/api/runs/${encodeURIComponent(id)}/fork`, { fromStepId, overrides }),
  resolve: (runId: string, key: string, decision: string, extra: { note?: string; result?: unknown } = {}) =>
    req<{ ok: boolean }>('POST', `/api/runs/${encodeURIComponent(runId)}/signals/${encodeURIComponent(key)}`, {
      decision,
      by: 'dashboard',
      ...extra,
    }),
  killWorker: (id: string) => req<{ ok: boolean }>('POST', `/api/workers/${encodeURIComponent(id)}/kill`),
  spawnWorker: () => req<{ ok: boolean; id: string }>('POST', '/api/workers/spawn'),
};

export const usd = (n: number) =>
  n === 0 ? '$0' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(n < 1 ? 3 : 2)}`;

export const ms = (n: number | undefined) =>
  n === undefined ? '' : n < 1000 ? `${Math.round(n)}ms` : n < 60_000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n / 60_000)}m`;

export const ago = (iso: string) => {
  const d = Date.now() - Date.parse(iso);
  return d < 5000 ? 'just now' : `${ms(d)} ago`;
};

export const shortId = (id: string) => (id.length > 22 ? `${id.slice(0, 10)}…${id.slice(-8)}` : id);
