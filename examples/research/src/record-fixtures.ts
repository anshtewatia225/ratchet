// Records example runs (every run in the tree) as replay fixtures: `pnpm tsx examples/research/src/record-fixtures.ts`
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MemoryStore, Registry, RunExecution } from '@ratchet/core';
import { MockProvider, pricing } from '@ratchet/llm';
import { researchScenarios, researchWorkflows } from './index.ts';

const out = path.join(import.meta.dirname, '..', 'fixtures');
mkdirSync(out, { recursive: true });

const store = new MemoryStore();
const registry = new Registry().register(...researchWorkflows);
const deps = { store, registry, providers: { mock: new MockProvider({ scenarios: researchScenarios }) }, pricing };
const drain = async () => {
  for (;;) {
    const c = await store.claimRun('rec', 30_000);
    if (!c) return;
    await new RunExecution(deps, c).start();
  }
};

await store.createRun({ id: 'fixture-approved', workflow: 'research', workflowVersion: 1, input: { question: 'How do durable workflows work?' } });
await store.createRun({ id: 'fixture-rejected', workflow: 'research', workflowVersion: 1, input: { question: 'Should agents be durable?' } });
await drain();
for (const s of await store.listSignals({ status: 'pending' })) {
  const approve = s.runId === 'fixture-approved';
  await store.resolveSignal(s.runId, s.key, {
    decision: approve ? 'approve' : 'reject',
    by: 'recorder',
    note: approve ? null : 'too short',
  });
}
await drain();

for (const run of await store.listRuns()) {
  const events = await store.loadEvents(run.id);
  const file = path.join(out, `${run.id.replace(/[^a-z0-9-]/gi, '_')}.json`);
  writeFileSync(file, JSON.stringify({ run, events }, null, 2) + '\n');
  console.log(`${run.status.padEnd(10)} ${file}`);
}
