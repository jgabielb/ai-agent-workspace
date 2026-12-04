import { createHash, randomUUID } from 'node:crypto';
import type { WorkspaceStore } from './store.js';
import type { CliResultRecord, CliRunnerRequest } from '../src/shared.js';
import type { createCliRunners } from './cli-runners.js';
import { createWorkspaceMcpProxy } from './mcp-proxy.js';
import { openPrivateMcpTransport } from './mcp-private-transport.js';
import { createMcpOutcomeRecorder } from './mcp-outcome-recorder.js';

export type CliRunners = ReturnType<typeof createCliRunners>;

/** Claims commit before the only call site that can launch a real CLI process. */
export function createCliCoordinator(store: WorkspaceStore, runners: CliRunners, options: { fixtureMcp?: boolean } = {}) {
  const instanceId = randomUUID();
  const jobs = new Map<string, { runId: string; taskId: string; webResearch: boolean; abort: AbortController; promise: Promise<void> }>();
  const pendingResults = new Map<string, CliResultRecord>();
  const mcpOutcomes = createMcpOutcomeRecorder(store);
  let closing = false;
  let refreshing: Promise<Awaited<ReturnType<WorkspaceStore['getState']>>> | null = null;
  let persisting: Promise<boolean> | null = null;

  function unknownResult(request: CliRunnerRequest, elapsedMs: number): CliResultRecord {
    const message = 'The CLI coordinator could not record a verified process result. Outcome and cost remain unknown.';
    return {
      id: randomUUID(), invocation_id: request.invocation_id, run_id: request.run_id,
      task_run_id: request.task_run_id, runner_kind: request.runner_kind, dispatch_token: request.dispatch_token,
      status: 'unknown', output: null, requested_model: request.requested_model, reported_model: null,
      input_tokens: null, output_tokens: null, cached_input_tokens: null, cache_write_tokens: null, reasoning_tokens: null,
      cost_estimate_usd: null, cost_basis: 'unavailable', session_id: null,
      recorded_at: new Date().toISOString(), duration_ms: Math.max(0, Math.round(elapsedMs)), error: message, exit_code: null,
      evidence_hash: createHash('sha256').update(message).digest('hex'), process_closed: false,
      ...(request.web_research === true ? { web_research_requested: true, web_evidence_status: 'missing' as const, web_activity: [], sources: [] } : {}),
    };
  }

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => store.updateCliStatuses(await runners.probe()))();
    try { return await refreshing; } finally { refreshing = null; }
  }

  async function persistCapturedResults() {
    if (persisting) { await persisting; return persistCapturedResults(); }
    persisting = (async () => {
      for (const result of pendingResults.values()) {
        try { await store.completeCli(result); pendingResults.delete(result.invocation_id); }
        catch { return false; }
      }
      return true;
    })();
    try { return await persisting; } finally { persisting = null; }
  }

  return {
    instanceId,
    pendingResultCount: () => pendingResults.size,
    pendingMcpResultCount: () => mcpOutcomes.pendingCount(),
    async initialize() {
      await store.recoverCli(instanceId);
      await refresh();
    },
    refresh,
    async pump() {
      if (closing) return;
      // Retry only captured evidence. Never repeat a paid CLI call after a storage failure.
      if (!(await persistCapturedResults())) return;
      if (!(await mcpOutcomes.flush())) return;
      const state = await store.getState();
      for (const job of jobs.values()) {
        const run = state.runs.find(item => item.id === job.runId);
        const task = run?.tasks.find(item => item.id === job.taskId);
        const webRevoked = job.webResearch && (state.cli?.settings.web_research_enabled !== true
          || run?.cli_web_research_allowed !== true
          || task?.policy_snapshot.denied_actions.some(action => ['*', 'model.invoke', 'web.research', 'web.search', 'web.fetch'].includes(action)));
        if (!run || run.stop_intent || webRevoked) job.abort.abort();
      }
      if (!state.cli?.settings.enabled) return;
      const maximum = state.cli.settings.max_concurrent_calls;
      const ready = state.cli.runner_statuses.filter(status => status.detected && status.authenticated === true).map(status => status.runner_kind);
      while (!closing && jobs.size < maximum && ready.length) {
        const request = await store.claimCli(instanceId, ready);
        if (!request) break;
        const abort = new AbortController();
        const promise = (async () => {
          const started = performance.now();
          let result: CliResultRecord;
          let endpoint: Awaited<ReturnType<typeof openPrivateMcpTransport>> | undefined;
          let runnerStarted = false;
          try {
            if (request.mcp_required) {
              if (!options.fixtureMcp || request.runner_kind !== 'codex_cli') throw new Error('MCP execution is not verified for this adapter.');
              const proxy = createWorkspaceMcpProxy(store, { run_id: request.run_id, task_run_id: request.task_run_id, invocation_id: request.invocation_id, dispatch_token: request.dispatch_token }, mcpOutcomes);
              endpoint = await openPrivateMcpTransport(proxy);
            }
            if (abort.signal.aborted) throw new Error('Invocation cancelled before runner launch.');
            runnerStarted = true;
            result = await runners.run(request, abort.signal, endpoint ? { url: endpoint.url, bearer: endpoint.bearer } : undefined);
          } catch {
            result = unknownResult(request, performance.now() - started);
            if (!runnerStarted) { result.status = 'failed'; result.process_closed = true; result.error = 'CLI runner was not started because its requested tool profile could not be prepared.'; }
          }
          finally { await endpoint?.close().catch(() => {}); }
          pendingResults.set(result.invocation_id, result);
          await persistCapturedResults();
        })().finally(() => jobs.delete(request.invocation_id));
        jobs.set(request.invocation_id, { runId: request.run_id, taskId: request.task_run_id, webResearch: request.web_research === true, abort, promise });
        // Observe rejection; a failed completion leaves its durable latch for recovery.
        void promise.catch(() => {});
      }
    },
    async close() {
      closing = true;
      for (const job of jobs.values()) job.abort.abort();
      await Promise.allSettled([...jobs.values()].map(job => job.promise));
      await persistCapturedResults();
      await mcpOutcomes.flush();
      if (refreshing) await refreshing.catch(() => {});
    },
  };
}
