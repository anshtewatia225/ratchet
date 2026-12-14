import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ago, ms, shortId, usd, type Approval, type RunRecord } from './api.ts';
import { go } from './live.ts';

// Status never relies on color alone: every badge has an icon and a label.
const STATUS: Record<string, { icon: string; label: string; cls: string }> = {
  queued: { icon: '○', label: 'Queued', cls: 'st-neutral' },
  running: { icon: '◐', label: 'Running', cls: 'st-running' },
  suspended: { icon: '⏸', label: 'Waiting', cls: 'st-warning' },
  completed: { icon: '✓', label: 'Completed', cls: 'st-good' },
  failed: { icon: '✕', label: 'Failed', cls: 'st-critical' },
  cancelled: { icon: '⊘', label: 'Cancelled', cls: 'st-neutral' },
};

export function StatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { icon: '?', label: status, cls: 'st-neutral' };
  return (
    <span className={`badge ${s.cls}`}>
      <span aria-hidden>{s.icon}</span> {s.label}
    </span>
  );
}

export function StatTiles() {
  const { data } = useQuery({ queryKey: ['stats'], queryFn: api.stats });
  const tiles = [
    { label: 'Runs', value: data ? String(data.runs) : '–' },
    { label: 'Running', value: data ? String(data.byStatus.running ?? 0) : '–' },
    { label: 'Waiting for approval', value: data ? String(data.pendingApprovals) : '–' },
    { label: 'LLM calls', value: data ? String(data.llmCalls) : '–' },
    { label: 'Total cost', value: data ? usd(data.costUsd) : '–' },
  ];
  return (
    <div className="tiles">
      {tiles.map((t) => (
        <div className="tile" key={t.label}>
          <div className="tile-label">{t.label}</div>
          <div className="tile-value">{t.value}</div>
        </div>
      ))}
    </div>
  );
}

export function StartRun() {
  const qc = useQueryClient();
  const [question, setQuestion] = useState('How do durable execution engines survive crashes?');
  const start = useMutation({
    mutationFn: () => api.start('research', { question }),
    onSuccess: (run) => {
      void qc.invalidateQueries({ queryKey: ['runs'] });
      go(`/runs/${run.id}`);
    },
  });
  return (
    <form
      className="start"
      onSubmit={(e) => {
        e.preventDefault();
        start.mutate();
      }}
    >
      <input
        aria-label="Research question"
        value={question}
        onChange={(e) => setQuestion(e.target.value)}
        placeholder="Ask the research agent a question"
      />
      <button className="primary" disabled={start.isPending || !question.trim()}>
        Start research run
      </button>
      {start.error && <span className="error">{(start.error as Error).message}</span>}
    </form>
  );
}

export function RunsTable() {
  const { data: runs = [] } = useQuery({ queryKey: ['runs'], queryFn: api.runs });
  return (
    <section className="card">
      <h2>Runs</h2>
      {runs.length === 0 ? (
        <p className="muted">No runs yet. Start one above.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Run</th>
              <th>Workflow</th>
              <th>Status</th>
              <th className="num">LLM calls</th>
              <th className="num">Cost</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r: RunRecord) => (
              <tr key={r.id} className="clickable" onClick={() => go(`/runs/${r.id}`)}>
                <td className="mono">
                  {shortId(r.id)}
                  {r.forkedFromRunId && <span className="tag">fork</span>}
                </td>
                <td>{r.workflow}</td>
                <td>
                  <StatusBadge status={r.status} />
                </td>
                <td className="num">{r.llmCalls}</td>
                <td className="num">{usd(r.costUsd)}</td>
                <td className="muted">{ago(r.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function WorkersPanel({ leaseMs = 5000 }: { leaseMs?: number }) {
  const qc = useQueryClient();
  const { data: workers = [] } = useQuery({ queryKey: ['workers'], queryFn: api.workers });
  const kill = useMutation({
    mutationFn: api.killWorker,
    onSettled: () => qc.invalidateQueries({ queryKey: ['workers'] }),
  });
  const spawn = useMutation({
    mutationFn: api.spawnWorker,
    onSettled: () => qc.invalidateQueries({ queryKey: ['workers'] }),
  });
  return (
    <section className="card">
      <div className="card-head">
        <h2>Workers</h2>
        <button onClick={() => spawn.mutate()} disabled={spawn.isPending}>
          + Add worker
        </button>
      </div>
      {workers.length === 0 && <p className="muted">No workers running.</p>}
      <ul className="list">
        {workers.map((w) => {
          const alive = w.heartbeatAgeMs < leaseMs;
          return (
            <li key={w.id} className="worker">
              <div>
                <div className="mono">{w.id}</div>
                <div className="muted small">
                  pid {w.pid} · {w.activeRuns} active · heartbeat {ms(w.heartbeatAgeMs)} ago
                </div>
              </div>
              <span className={`badge ${alive ? 'st-good' : 'st-critical'}`}>
                <span aria-hidden>{alive ? '●' : '✕'}</span> {alive ? 'Alive' : 'Unresponsive'}
              </span>
              <button
                className="danger"
                title="Hard-kill this worker process (kill -9). Its runs resume elsewhere once the lease expires."
                onClick={() => kill.mutate(w.id)}
                disabled={kill.isPending}
              >
                Kill
              </button>
            </li>
          );
        })}
      </ul>
      {kill.error && <p className="error">{(kill.error as Error).message}</p>}
    </section>
  );
}

const KIND_LABEL: Record<string, string> = {
  manual: 'Approval',
  policy: 'Policy gate',
  outcome_unknown: 'Unknown outcome',
};

export function ApprovalsPanel({ runIds }: { runIds?: string[] }) {
  const qc = useQueryClient();
  const { data = [] } = useQuery({ queryKey: ['approvals'], queryFn: api.approvals });
  const items = runIds ? data.filter((a) => runIds.includes(a.runId)) : data;
  const resolve = useMutation({
    mutationFn: (v: { a: Approval; decision: string; result?: unknown }) =>
      api.resolve(v.a.runId, v.a.key, v.decision, v.result !== undefined ? { result: v.result } : {}),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['approvals'] });
      void qc.invalidateQueries({ queryKey: ['events'] });
    },
  });
  if (runIds && items.length === 0) return null;
  return (
    <section className="card">
      <h2>Waiting for a human {items.length > 0 && <span className="count">{items.length}</span>}</h2>
      {items.length === 0 && <p className="muted">Nothing needs a decision.</p>}
      <ul className="list">
        {items.map((a) => (
          <ApprovalItem key={`${a.runId}/${a.key}`} a={a} onResolve={(decision, result) => resolve.mutate({ a, decision, result })} busy={resolve.isPending} />
        ))}
      </ul>
    </section>
  );
}

function ApprovalItem({ a, onResolve, busy }: { a: Approval; onResolve: (d: string, r?: unknown) => void; busy: boolean }) {
  const [result, setResult] = useState('null');
  const req = a.request as Record<string, unknown> | null;
  const preview = req && typeof req === 'object' && 'draft' in req ? String(req.draft) : JSON.stringify(req);
  return (
    <li className="approval">
      <div className="approval-head">
        <span className={`badge ${a.kind === 'outcome_unknown' ? 'st-serious' : 'st-warning'}`}>
          <span aria-hidden>{a.kind === 'outcome_unknown' ? '⚠' : '⏸'}</span> {KIND_LABEL[a.kind] ?? a.kind}
        </span>
        <a className="mono small" href={`#/runs/${a.runId}`}>
          {shortId(a.runId)}
        </a>
        <span className="muted small">{a.workflow}</span>
      </div>
      <pre className="preview">{preview}</pre>
      {a.kind === 'outcome_unknown' ? (
        <>
          <p className="small muted">
            A worker died while this at-most-once action was running. Check the external system, then say what happened.
          </p>
          <label className="small">
            Result if it happened (JSON):{' '}
            <input className="mono" value={result} onChange={(e) => setResult(e.target.value)} />
          </label>
          <div className="actions">
            <button disabled={busy} onClick={() => onResolve('mark_done', safeJson(result))}>
              It happened
            </button>
            <button disabled={busy} onClick={() => onResolve('retry')}>
              It didn&apos;t happen: retry
            </button>
            <button className="danger" disabled={busy} onClick={() => onResolve('fail')}>
              Fail the step
            </button>
          </div>
        </>
      ) : (
        <div className="actions">
          <button className="primary" disabled={busy} onClick={() => onResolve('approve')}>
            Approve
          </button>
          <button disabled={busy} onClick={() => onResolve('reject')}>
            Reject
          </button>
        </div>
      )}
    </li>
  );
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
