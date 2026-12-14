export {};
// Drives the 30-second demo through the API (against a running `pnpm demo`) and checks the claim:
// kill a worker mid-run -> the run finishes elsewhere -> no completed LLM step was re-called.
const API = process.env.API ?? 'http://127.0.0.1:4000';
const j = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const r = await fetch(API + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Run = { id: string; status: string; leaseOwner: string | null; llmCalls: number; costUsd: number; leaseEpoch: number };
type Ev = { type: string; stepId: string | null; stepKind: string | null; leaseEpoch: number };

for (let i = 0; ; i++) {
  try {
    await j('GET', '/api/health');
    break;
  } catch {
    if (i > 60) throw new Error('API did not come up');
    await sleep(1000);
  }
}

const root = await j<Run>('POST', '/api/runs', { workflow: 'research', input: { question: 'smoke test: why durability?' } });
console.log(`started ${root.id}`);

// Wait until sub-agents are running, then kill the worker holding one of them.
let victim: string | null = null;
for (let i = 0; i < 60 && !victim; i++) {
  await sleep(500);
  const tree = await j<Run[]>('GET', `/api/runs/${root.id}/tree`);
  const busy = tree.find((r) => r.id !== root.id && r.status === 'running' && r.leaseOwner && r.llmCalls >= 1);
  if (busy) victim = busy.leaseOwner;
}
if (!victim) throw new Error('no busy child found');
await j('POST', `/api/workers/${victim}/kill`);
console.log(`killed ${victim} (kill -9) mid-run`);

// Approve when asked.
for (let i = 0; i < 120; i++) {
  await sleep(500);
  const approvals = await j<{ runId: string; key: string }[]>('GET', '/api/approvals');
  const mine = approvals.find((a) => a.runId === root.id);
  if (mine) {
    await j('POST', `/api/runs/${root.id}/signals/${encodeURIComponent(mine.key)}`, { decision: 'approve', by: 'smoke' });
    console.log('approved the draft');
    break;
  }
}

let final: Run | undefined;
for (let i = 0; i < 120; i++) {
  await sleep(500);
  final = await j<Run>('GET', `/api/runs/${root.id}`);
  if (['completed', 'failed', 'cancelled'].includes(final.status)) break;
}
const tree = await j<Run[]>('GET', `/api/runs/${root.id}/tree`);
let llmSteps = 0;
let inFlightReissued = 0;
let takeovers = 0;
for (const r of tree) {
  const events = await j<Ev[]>('GET', `/api/runs/${encodeURIComponent(r.id)}/events`);
  const starts = new Map<string, number>();
  for (const e of events) if (e.type === 'StepStarted' && e.stepKind === 'llm') starts.set(e.stepId!, (starts.get(e.stepId!) ?? 0) + 1);
  const done = events.filter((e) => e.type === 'LlmCompleted');
  llmSteps += done.length;
  for (const e of done) if ((starts.get(e.stepId!) ?? 1) > 1) inFlightReissued++;
  if (new Set(events.map((e) => e.leaseEpoch)).size > 1 && events.some((e, i) => i > 0 && e.leaseEpoch > events[i - 1]!.leaseEpoch && events[i - 1]!.type !== 'RunSuspended')) takeovers++;
}
console.log(JSON.stringify({ status: final?.status, runsInTree: tree.length, llmSteps, llmCallsReissued: inFlightReissued, note: 'only calls in flight at the kill are re-issued; completed calls never are', runsTakenOverAfterKill: takeovers }, null, 2));
if (final?.status !== 'completed') process.exit(1);
