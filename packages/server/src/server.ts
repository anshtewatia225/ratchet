// HTTP API + SSE for the dashboard.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { forkRun, isTerminalStatus, type Registry, type Store, type StoreNotification } from '@ratchet/core';

export interface ServerOptions {
  store: Store;
  registry: Registry;
  /** Enables dev-only endpoints (kill/spawn worker). */
  dev?: boolean;
  /** Spawns a worker process (dev only). */
  spawnWorker?: () => Promise<string>;
  dashboardDir?: string;
  logger?: boolean;
}

const StartRun = z.object({
  workflow: z.string().min(1),
  version: z.number().int().positive().optional(),
  input: z.unknown().optional(),
  id: z.string().min(1).max(200).optional(),
});
const Resolve = z.object({
  decision: z.enum(['approve', 'reject', 'retry', 'mark_done', 'fail']),
  by: z.string().max(100).optional(),
  note: z.string().max(2000).optional(),
  result: z.unknown().optional(),
});
const Fork = z.object({
  fromStepId: z.string().min(1),
  overrides: z
    .object({
      llm: z
        .record(z.string(), z.object({ model: z.string().optional(), system: z.string().optional(), temperature: z.number().optional() }))
        .optional(),
    })
    .optional(),
});
const ListQuery = z.object({
  status: z.enum(['queued', 'running', 'suspended', 'completed', 'failed', 'cancelled']).optional(),
  all: z.enum(['1', 'true']).optional(),
  limit: z.coerce.number().int().positive().max(1000).optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown, reply: FastifyReply): T | undefined {
  const r = schema.safeParse(value ?? {});
  if (!r.success) {
    void reply.code(400).send({ error: 'invalid request', issues: r.error.issues });
    return undefined;
  }
  return r.data;
}

/** Opens a Server-Sent Events response. */
function sse(req: FastifyRequest, reply: FastifyReply) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);
  const closers: (() => void)[] = [() => clearInterval(keepAlive)];
  req.raw.on('close', () => closers.forEach((c) => c()));
  return {
    send: (event: string, data: unknown, id?: number) => {
      res.write(`${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    onClose: (fn: () => void) => closers.push(fn),
  };
}

export async function buildServer(opts: ServerOptions): Promise<FastifyInstance> {
  const { store, registry } = opts;
  const app = Fastify({ logger: opts.logger ?? false });

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/workflows', async () => registry.list());

  app.get('/api/stats', async () => {
    const roots = await store.listRuns({ rootsOnly: true, limit: 1000 });
    const all = await store.listRuns({ limit: 1000 });
    const byStatus: Record<string, number> = {};
    for (const r of roots) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    const workers = await store.listWorkers();
    return {
      runs: roots.length,
      byStatus,
      costUsd: all.reduce((s, r) => s + r.costUsd, 0),
      llmCalls: all.reduce((s, r) => s + r.llmCalls, 0),
      pendingApprovals: (await store.listSignals({ status: 'pending' })).length,
      workers: workers.length,
    };
  });

  app.get('/api/runs', async (req, reply) => {
    const q = parse(ListQuery, req.query, reply);
    if (!q) return;
    return store.listRuns({ status: q.status, rootsOnly: !q.all, limit: q.limit ?? 100 });
  });

  app.post('/api/runs', async (req, reply) => {
    const body = parse(StartRun, req.body, reply);
    if (!body) return;
    const version = body.version ?? registry.latestVersion(body.workflow);
    if (version === undefined || !registry.get(body.workflow, version)) {
      return reply.code(400).send({ error: `unknown workflow ${body.workflow}` });
    }
    const run = await store.createRun({
      id: body.id ?? `run-${randomUUID()}`,
      workflow: body.workflow,
      workflowVersion: version,
      input: body.input ?? null,
    });
    return reply.code(201).send(run);
  });

  app.get('/api/runs/:id', async (req, reply) => {
    const run = await store.getRun((req.params as { id: string }).id);
    return run ?? reply.code(404).send({ error: 'not found' });
  });

  app.get('/api/runs/:id/tree', async (req, reply) => {
    const run = await store.getRun((req.params as { id: string }).id);
    if (!run) return reply.code(404).send({ error: 'not found' });
    return store.listRuns({ rootRunId: run.rootRunId, limit: 1000 });
  });

  app.get('/api/runs/:id/events', async (req) => {
    const after = Number((req.query as { after?: string }).after ?? -1);
    return store.loadEvents((req.params as { id: string }).id, after);
  });

  app.get('/api/runs/:id/signals', async (req) =>
    store.listSignals({ runId: (req.params as { id: string }).id }),
  );

  // Live event stream for one run. Resumes after Last-Event-ID (or ?after=) on reconnect, so the
  // client never misses or duplicates an event.
  app.get('/api/runs/:id/events/stream', async (req, reply) => {
    const runId = (req.params as { id: string }).id;
    const header = req.headers['last-event-id'];
    let last = Number(header ?? (req.query as { after?: string }).after ?? -1);
    if (!Number.isFinite(last)) last = -1;
    const stream = sse(req, reply);
    let busy = false;
    let again = false;
    let closed = false;
    const flush = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const events = await store.loadEvents(runId, last);
          for (const e of events) {
            if (closed) return;
            stream.send('event', e, e.seq);
            last = e.seq;
          }
        } while (again && !closed);
      } finally {
        busy = false;
      }
    };
    const unsub = await store.subscribe((n) => {
      if (n.kind === 'run' && n.runId === runId) void flush();
    });
    const poll = setInterval(() => void flush(), 2000); // NOTIFY is only a hint
    stream.onClose(() => {
      closed = true;
      clearInterval(poll);
      void unsub();
    });
    await flush();
  });

  // Global change feed: the dashboard uses it to refetch what changed.
  app.get('/api/stream', async (req, reply) => {
    const stream = sse(req, reply);
    const unsub = await store.subscribe((n: StoreNotification) => {
      if (n.kind !== 'wake') stream.send(n.kind, n);
    });
    const tick = setInterval(() => stream.send('tick', { t: Date.now() }), 2000);
    stream.onClose(() => {
      clearInterval(tick);
      void unsub();
    });
  });

  app.post('/api/runs/:id/cancel', async (req, reply) => {
    const ok = await store.requestCancel((req.params as { id: string }).id);
    return ok ? { ok } : reply.code(409).send({ error: 'run is not active' });
  });

  app.post('/api/runs/:id/fork', async (req, reply) => {
    const body = parse(Fork, req.body, reply);
    if (!body) return;
    try {
      const run = await forkRun(store, (req.params as { id: string }).id, body.fromStepId, {
        overrides: body.overrides,
      });
      return reply.code(201).send(run);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.get('/api/approvals', async () => {
    const pending = await store.listSignals({ status: 'pending' });
    return Promise.all(
      pending.map(async (s) => {
        const run = await store.getRun(s.runId);
        return { ...s, workflow: run?.workflow, rootRunId: run?.rootRunId, runStatus: run?.status };
      }),
    );
  });

  app.post('/api/runs/:id/signals/:key', async (req, reply) => {
    const { id, key } = req.params as { id: string; key: string };
    const body = parse(Resolve, req.body, reply);
    if (!body) return;
    const r = await store.resolveSignal(id, key, {
      decision: body.decision,
      by: body.by ?? 'dashboard',
      note: body.note ?? null,
      result: body.result,
    });
    if (r === 'not_found') return reply.code(404).send({ error: 'no such approval' });
    if (r === 'already_resolved') return reply.code(409).send({ error: 'already resolved' });
    return { ok: true };
  });

  app.get('/api/workers', async () => store.listWorkers());

  if (opts.dev) {
    app.post('/api/workers/:id/kill', async (req, reply) => {
      const w = await store.getWorker((req.params as { id: string }).id);
      if (!w?.pid) return reply.code(404).send({ error: 'unknown worker' });
      try {
        process.kill(w.pid, 'SIGKILL');
      } catch (e) {
        return reply.code(409).send({ error: (e as Error).message });
      }
      await store.removeWorker(w.id);
      return { ok: true, killed: w.id, pid: w.pid };
    });
    app.post('/api/workers/spawn', async (_req, reply) => {
      if (!opts.spawnWorker) return reply.code(501).send({ error: 'spawning not configured' });
      return { ok: true, id: await opts.spawnWorker() };
    });
  }

  const dir = opts.dashboardDir;
  if (dir && existsSync(path.join(dir, 'index.html'))) {
    await app.register(fastifyStatic, { root: dir, prefix: '/' });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/api/') ? reply.code(404).send({ error: 'not found' }) : reply.sendFile('index.html'),
    );
  }

  return app;
}

export { isTerminalStatus };
