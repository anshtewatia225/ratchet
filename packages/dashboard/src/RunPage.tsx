import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ReactFlow, Background, type Edge, type Node } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api, ms, shortId, usd, type RunRecord, type StoredEvent } from './api.ts';
import { go } from './live.ts';
import { ApprovalsPanel, StatusBadge } from './panels.tsx';
import { buildTimeline, type StepRow } from './timeline.ts';

// Step kinds are categories: fixed slot order from the reference palette, never cycled.
export const KIND_ORDER = ['llm', 'tool', 'step', 'child', 'approval', 'sleep', 'value'] as const;
const KIND_NAME: Record<string, string> = {
  llm: 'LLM call',
  tool: 'Tool call',
  step: 'Step',
  child: 'Child run',
  approval: 'Approval',
  sleep: 'Sleep',
  value: 'Recorded value',
};

export function RunPage({ id }: { id: string }) {
  const { data: run, error } = useQuery({ queryKey: ['run', id], queryFn: () => api.run(id) });
  const { data: tree = [] } = useQuery({ queryKey: ['tree', id], queryFn: () => api.tree(id), enabled: !!run });
  const { data: events = [] } = useQuery({ queryKey: ['events', id], queryFn: () => api.events(id) });
  const cancel = useMutation({ mutationFn: () => api.cancel(id) });

  if (error) return <p className="error">Run not found.</p>;
  if (!run) return <p className="muted">Loading…</p>;
  const active = !['completed', 'failed', 'cancelled'].includes(run.status);

  return (
    <div className="run-page">
      <div className="run-head">
        <button onClick={() => go('/')}>← All runs</button>
        <h1 className="mono">{shortId(run.id)}</h1>
        <StatusBadge status={run.status} />
        <span className="muted">
          {run.workflow} v{run.workflowVersion}
        </span>
        {run.forkedFromRunId && (
          <a href={`#/runs/${run.forkedFromRunId}`} className="tag">
            forked from {shortId(run.forkedFromRunId)} @ step {run.forkedFromStepId}
          </a>
        )}
        <span className="spacer" />
        {active && (
          <button className="danger" onClick={() => cancel.mutate()} disabled={cancel.isPending}>
            Cancel run
          </button>
        )}
      </div>

      <div className="facts">
        <Fact label="LLM calls" value={String(run.llmCalls)} />
        <Fact label="Tokens" value={(run.inputTokens + run.outputTokens).toLocaleString()} />
        <Fact label="Cost" value={usd(run.costUsd)} />
        <Fact label="Lease epoch" value={String(run.leaseEpoch)} hint="Increments every time a worker claims the run" />
        <Fact label="Events" value={String(run.nextSeq)} />
        {run.status === 'completed' && <Fact label="Result" value={summarize(run.result)} wide />}
        {run.error && <Fact label="Error" value={`${run.error.name}: ${run.error.message}`} wide />}
      </div>

      <ApprovalsPanel runIds={tree.map((t) => t.id)} />

      {tree.length > 1 && <RunTree tree={tree} current={id} />}

      <Timeline runId={id} events={events} terminal={!active} />
    </div>
  );
}

function Fact({ label, value, hint, wide }: { label: string; value: string; hint?: string; wide?: boolean }) {
  return (
    <div className={`fact ${wide ? 'wide' : ''}`} title={hint}>
      <div className="tile-label">{label}</div>
      <div className="fact-value">{value}</div>
    </div>
  );
}

function summarize(v: unknown): string {
  const s = JSON.stringify(v);
  return s.length > 160 ? `${s.slice(0, 160)}…` : s;
}

function RunTree({ tree, current }: { tree: RunRecord[]; current: string }) {
  const { nodes, edges } = useMemo(() => {
    const depth = new Map<string, number>();
    const byId = new Map(tree.map((r) => [r.id, r]));
    const d = (r: RunRecord): number => {
      if (depth.has(r.id)) return depth.get(r.id)!;
      const v = r.parentRunId && byId.has(r.parentRunId) ? d(byId.get(r.parentRunId)!) + 1 : 0;
      depth.set(r.id, v);
      return v;
    };
    const rows = new Map<number, RunRecord[]>();
    for (const r of [...tree].sort((a, b) => a.id.localeCompare(b.id))) {
      const k = d(r);
      rows.set(k, [...(rows.get(k) ?? []), r]);
    }
    const nodes: Node[] = [];
    for (const [level, rs] of rows) {
      rs.forEach((r, i) => {
        nodes.push({
          id: r.id,
          position: { x: (i - (rs.length - 1) / 2) * 230, y: level * 110 },
          data: {
            label: (
              <div className={`tree-node ${r.id === current ? 'current' : ''}`}>
                <div className="small mono">{r.workflow}</div>
                <StatusBadge status={r.status} />
                <div className="small muted">
                  {r.llmCalls} calls · {usd(r.costUsd)}
                </div>
              </div>
            ),
          },
          style: { width: 200, padding: 0, border: 'none', background: 'transparent' },
        });
      });
    }
    const edges: Edge[] = tree
      .filter((r) => r.parentRunId && byId.has(r.parentRunId))
      .map((r) => ({ id: `${r.parentRunId}->${r.id}`, source: r.parentRunId!, target: r.id, animated: r.status === 'running' }));
    return { nodes, edges };
  }, [tree, current]);

  return (
    <section className="card">
      <h2>Run tree</h2>
      <div className="tree">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          fitView
          nodesDraggable={false}
          nodesConnectable={false}
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, n) => go(`/runs/${n.id}`)}
        >
          <Background gap={24} size={1} />
        </ReactFlow>
      </div>
    </section>
  );
}

function Timeline({ runId, events, terminal }: { runId: string; events: StoredEvent[]; terminal: boolean }) {
  const { rows, t0, t1: tNow } = useMemo(() => buildTimeline(events), [events]);
  const last = events.length ? Date.parse(events[events.length - 1]!.createdAt) : t0;
  const t1 = terminal ? last : tNow;
  const span = Math.max(1, t1 - t0);
  const [open, setOpen] = useState<string | null>(null);
  const [forking, setForking] = useState<StepRow | null>(null);
  const kinds = KIND_ORDER.filter((k) => rows.some((r) => r.kind === 'step' && r.stepKind === k));

  return (
    <section className="card">
      <div className="card-head">
        <h2>Step timeline</h2>
        <div className="legend" aria-label="Legend">
          {kinds.map((k) => (
            <span key={k} className="legend-item">
              <span className={`swatch k-${k}`} /> {KIND_NAME[k]}
            </span>
          ))}
        </div>
      </div>
      <table className="table timeline">
        <thead>
          <tr>
            <th>Step</th>
            <th>Kind</th>
            <th className="bar-col">Time</th>
            <th className="num">Duration</th>
            <th className="num">Tokens</th>
            <th className="num">Cost</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) =>
            r.kind === 'marker' ? (
              <tr key={`m${i}`} className={`marker tone-${r.tone}`}>
                <td colSpan={7}>{r.label}</td>
              </tr>
            ) : (
              <StepLine
                key={r.stepId}
                r={r}
                t0={t0}
                span={span}
                t1={t1}
                open={open === r.stepId}
                onToggle={() => setOpen(open === r.stepId ? null : r.stepId)}
                onFork={() => setForking(r)}
              />
            ),
          )}
        </tbody>
      </table>
      {forking && <ForkDialog runId={runId} step={forking} onClose={() => setForking(null)} />}
    </section>
  );
}

function StepLine(props: {
  r: StepRow;
  t0: number;
  t1: number;
  span: number;
  open: boolean;
  onToggle: () => void;
  onFork: () => void;
}) {
  const { r, t0, t1, span, open } = props;
  const end = r.end ?? t1;
  const left = ((r.start - t0) / span) * 100;
  const width = Math.max(0.6, ((end - r.start) / span) * 100);
  const stateLabel = { done: '', failed: ' (failed)', running: ' (running)', waiting: ' (waiting)' }[r.state];
  const tip = `${r.name}${stateLabel} · ${ms(r.durationMs ?? end - r.start)}${r.attempts && r.attempts > 1 ? ` · ${r.attempts} attempts` : ''}${r.epochs.length > 1 ? ` · spans lease epochs ${r.epochs.join(', ')}` : ''}`;
  return (
    <>
      <tr className={`step state-${r.state}`} onClick={props.onToggle}>
        <td>
          <span className="mono small muted">{r.stepId}</span> {r.name}
          {r.reused && <span className="tag" title="Copied from the source run's journal; not re-executed">reused</span>}
          {r.untrusted && <span className="tag warn" title="Output came from outside the trust boundary">untrusted</span>}
          {r.attempts !== undefined && r.attempts > 1 && <span className="tag">{r.attempts} attempts</span>}
          {r.state === 'failed' && <span className="tag bad">✕ failed</span>}
          {r.note && <div className="small muted">{r.note}</div>}
        </td>
        <td className="small">{KIND_NAME[r.stepKind] ?? r.stepKind}</td>
        <td className="bar-col">
          <div className="track" title={tip}>
            <div
              className={`bar k-${r.stepKind} ${r.state === 'waiting' || r.state === 'running' ? 'live' : ''}`}
              style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }}
            />
          </div>
        </td>
        <td className="num">{r.durationMs !== undefined ? ms(r.durationMs) : r.end ? ms(r.end - r.start) : '…'}</td>
        <td className="num">{r.tokens ?? ''}</td>
        <td className="num">{r.costUsd !== undefined ? usd(r.costUsd) : ''}</td>
        <td>
          {(r.stepKind === 'llm' || r.stepKind === 'tool' || r.stepKind === 'step') && (
            <button
              className="small-btn"
              title="Create a new run that reuses everything before this step and runs this step and the rest live"
              onClick={(e) => {
                e.stopPropagation();
                props.onFork();
              }}
            >
              Fork from here
            </button>
          )}
        </td>
      </tr>
      {open && (
        <tr className="detail">
          <td colSpan={7}>
            {r.events.map((e) => (
              <details key={e.seq} open={e.type.endsWith('Completed') || e.type === 'StepFailed'}>
                <summary className="mono small">
                  #{e.seq} {e.type} · epoch {e.leaseEpoch} · {new Date(e.createdAt).toLocaleTimeString()}
                </summary>
                <pre>{JSON.stringify(e.payload, null, 2)}</pre>
              </details>
            ))}
          </td>
        </tr>
      )}
    </>
  );
}

function ForkDialog({ runId, step, onClose }: { runId: string; step: StepRow; onClose: () => void }) {
  const llmEvent = step.events.find((e) => e.type === 'LlmCompleted');
  const request = (llmEvent?.payload as { request?: { system?: string; model?: string } } | undefined)?.request;
  const [system, setSystem] = useState(request?.system ?? '');
  const [model, setModel] = useState(request?.model ?? '');
  const fork = useMutation({
    mutationFn: () =>
      api.fork(
        runId,
        step.stepId,
        step.stepKind === 'llm'
          ? { llm: { [step.name]: { ...(system !== request?.system ? { system } : {}), ...(model !== request?.model ? { model } : {}) } } }
          : undefined,
      ),
    onSuccess: (run) => {
      onClose();
      go(`/runs/${run.id}`);
    },
  });
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" role="dialog" aria-label="Fork run" onClick={(e) => e.stopPropagation()}>
        <h2>Fork from step {step.stepId}: {step.name}</h2>
        <p className="muted small">
          Every step that finished before this one is reused from the journal (no LLM calls, no side effects). This step and
          everything after it runs live in a new run.
        </p>
        {step.stepKind === 'llm' && (
          <>
            <label>
              System prompt
              <textarea rows={4} value={system} onChange={(e) => setSystem(e.target.value)} />
            </label>
            <label>
              Model
              <input value={model} onChange={(e) => setModel(e.target.value)} />
            </label>
          </>
        )}
        <div className="actions">
          <button className="primary" onClick={() => fork.mutate()} disabled={fork.isPending}>
            Create fork
          </button>
          <button onClick={onClose}>Cancel</button>
        </div>
        {fork.error && <p className="error">{(fork.error as Error).message}</p>}
      </div>
    </div>
  );
}
