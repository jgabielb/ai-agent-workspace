import Fastify, { LogController } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { createStore, type WorkspaceStore } from './store.js';
import { createCliRunners } from './cli-runners.js';
import { createCliCoordinator, type CliRunners } from './cli-coordinator.js';
import type { LocalCommand } from '../src/shared.js';
import { frameworkSchema } from '../src/framework.js';
import { discoverMcp, executeMcpCall } from './mcp-discovery.js';

const commandSchema = z.object({
  type: z.enum(['process.save', 'process.create', 'process.publish', 'process.start', 'process.layout', 'scope.create', 'scope.closure_rule', 'scope.review_rule', 'scope.metric_rules', 'project.create', 'company.create_example', 'memory.record', 'memory.promote', 'memory.revise', 'unit_review.create', 'unit_review.decide', 'project_flow.save', 'project_flow.start', 'project_flow.validate', 'project_flow.validate_closure', 'project_flow.rework_closure', 'framework.import', 'framework.adopt', 'skill.import', 'validator.import', 'mcp.server.save', 'mcp.call.prepare', 'mcp.call.resolve', 'agent.save', 'policy.save', 'approval.decide', 'validation.resolve', 'run.pause', 'run.resume', 'run.cancel', 'run.add_verification', 'team.retry_worker', 'team.revise_plan', 'human.submit', 'cli.configure', 'cli.create_example']),
  payload: z.record(z.string(), z.unknown()),
  expected_revision: z.number().int().nonnegative().optional(),
  idempotency_key: z.string().min(8).max(128),
}).strict();
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function createApp(store: WorkspaceStore, options: { worker?: boolean; logger?: boolean; cliRunners?: CliRunners } = {}) {
  await store.recoverMcp();
  const app = Fastify({ logger: options.logger ?? false, logController: new LogController({ disableRequestLogging: true }), bodyLimit: 512 * 1024 });
  const coordinator = options.cliRunners ? createCliCoordinator(store, options.cliRunners) : null;
  const pendingMcpResults = new Map<string, { token: string; outcome: Awaited<ReturnType<typeof executeMcpCall>> }>();
  let retryingMcp = false;
  const retryMcpResults = async () => {
    if (retryingMcp) return;
    retryingMcp = true;
    try {
      for (const [id, result] of pendingMcpResults) {
        try { await store.finishMcp(id, result.token, result.outcome); pendingMcpResults.delete(id); }
        catch (error) { app.log.error(error); }
      }
    } finally { retryingMcp = false; }
  };
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const origin = request.headers.origin;
    if (origin && request.method !== 'GET') {
      const allowed = new URL(origin);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(allowed.hostname) || allowed.host !== request.headers.host) {
        return reply.code(403).send({ code: 'ORIGIN_NOT_ALLOWED', message: 'Use this local workspace from its own browser address.' });
      }
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    const e = error as Error & { statusCode?: number; status?: number; code?: string; details?: unknown };
    const candidate = e.statusCode ?? e.status;
    const status = candidate && candidate >= 400 && candidate < 600 ? candidate : 400;
    reply.code(status).send({ code: e.code ?? 'COMMAND_REJECTED', message: e.message, details: e.details });
  });
  app.get('/api/local/health', async () => ({ ok: true, mode: 'local', cli_enabled: (await store.getState()).cli?.settings.enabled ?? false, cli_pending_result_commits: coordinator?.pendingResultCount() ?? 0, mcp_pending_result_commits: pendingMcpResults.size + (coordinator?.pendingMcpResultCount() ?? 0), storage: 'PGlite', authentication: 'loopback-local-owner' }));
  app.get('/api/local/state', async () => { const state = await store.getState(); if (state.cli) state.cli.pending_result_commits = coordinator?.pendingResultCount() ?? 0; return state; });
  app.get('/api/local/framework-schema', async () => z.toJSONSchema(frameworkSchema));
  app.post('/api/local/commands', async (request, reply) => {
    const parsed = commandSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ code: 'INVALID_COMMAND', message: 'The command does not match the local API contract.', details: parsed.error.issues });
    return store.execute(parsed.data as LocalCommand);
  });
  app.post<{ Params: { id: string } }>('/api/local/mcp/:id/discover', async request => {
    const state = await store.getState();
    const server = state.mcp_servers?.find(item => item.id === request.params.id);
    if (!server) throw Object.assign(new Error('MCP server not found.'), { statusCode: 404, code: 'NOT_FOUND' });
    const discovered = await discoverMcp(server);
    return { state: await store.recordMcpDiscovery(server.id, server.revision, discovered) };
  });
  app.post<{ Params: { id: string } }>('/api/local/mcp/calls/:id/dispatch', async request => {
    const claimed = await store.claimMcp(request.params.id);
    const outcome = await executeMcpCall(claimed.server, claimed.call);
    const id = claimed.call.id; const token = claimed.call.dispatch_token!;
    pendingMcpResults.set(id, { token, outcome });
    try {
      const state = await store.finishMcp(id, token, outcome); pendingMcpResults.delete(id); return { state };
    } catch {
      throw Object.assign(new Error('MCP result is awaiting local storage; the saved outcome will be retried without another tool call.'), { statusCode: 503, code: 'MCP_RESULT_PENDING' });
    }
  });
  app.post('/api/local/cli/refresh', async (_request, reply) => {
    if (!coordinator) return reply.code(503).send({ code: 'CLI_COORDINATOR_UNAVAILABLE', message: 'CLI detection is not enabled in this server instance.' });
    return { state: await coordinator.refresh() };
  });
  await app.register(fastifyStatic, { root: resolve(root, 'dist'), prefix: '/', index: ['index.html'] });
  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/api/')) return reply.code(404).send({ code: 'NOT_FOUND', message: 'This API operation is not implemented in the local slice.' });
    return reply.sendFile('index.html');
  });
  let busy = false;
  const timer = options.worker === false ? null : setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await store.advance(); await coordinator?.pump(); await retryMcpResults(); } catch (error) { app.log.error(error); }
    finally { busy = false; }
  }, 600);
  app.addHook('onClose', async () => { if (timer) clearInterval(timer); while (busy) await new Promise(resolve => setTimeout(resolve, 10)); await retryMcpResults(); await coordinator?.close(); });
  await coordinator?.initialize();
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir = resolve(process.env.AGENT_WORKSPACE_DATA_DIR ?? resolve(root, '.data'));
  await mkdir(dataDir, { recursive: true });
  const lockPath = resolve(dataDir, 'owner.lock');
  try {
    const existing = JSON.parse(await readFile(lockPath, 'utf8')) as { pid: number };
    try { process.kill(existing.pid, 0); throw new Error(`Agent Workspace is already running in process ${existing.pid}.`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    await unlink(lockPath);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await writeFile(lockPath, JSON.stringify({ pid: process.pid }), { flag: 'wx' });
  let store: WorkspaceStore | undefined;
  try {
    store = await createStore(resolve(dataDir, 'postgres'));
    const app = await createApp(store, { logger: true, cliRunners: createCliRunners({ cwd: resolve(dataDir, 'cli-jobs') }) });
    const address = await app.listen({ host: '127.0.0.1', port: Number(process.env.AGENT_WORKSPACE_PORT ?? 4317) });
    process.stdout.write(`\nAgent Workspace: ${address}\nSimulation is available. Real CLI tests require explicit enablement in Connections.\nData: ${dataDir}\n`);
    let closing = false;
    const shutdown = async () => {
      if (closing) return; closing = true;
      await app.close(); await store!.close(); await unlink(lockPath).catch(() => {}); process.exit(0);
    };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  } catch (error) {
    if (store) await store.close().catch(() => {});
    await unlink(lockPath).catch(() => {}); throw error;
  }
}
