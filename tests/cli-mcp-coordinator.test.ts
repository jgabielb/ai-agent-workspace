import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createCliCoordinator } from '../server/cli-coordinator.js';
import { applyCommand, cancelPreparedMcpCall, claimCliInvocation, claimMcpCall, completeCliInvocation, finishMcpCall, pinMcpToolSchemas, tick } from '../server/engine.js';
import { discoverMcp } from '../server/mcp-discovery.js';
import { seedState } from '../server/seed.js';
import type { CliResultRecord, CliRunnerRequest, LocalCommand } from '../src/shared.js';

test('fixture coordinator connects a claimed Codex invocation to its private MCP proxy', async t => {
  const state = seedState();
  const send = (type: LocalCommand['type'], payload: Record<string, unknown>, revision?: number) => applyCommand(state, { type, payload, expected_revision: revision, idempotency_key: randomUUID() });
  send('cli.configure', { enabled: true, prepare_compatible_profiles: true });
  const processId = send('cli.create_example', {}).result.id;
  const draft = structuredClone(state.processes.find(process => process.id === processId)!);
  draft.tasks = draft.tasks.slice(0, 1); draft.edges = []; draft.tasks[0].model_id = 'cli-codex';
  send('process.save', { process: draft }, draft.revision); send('process.publish', { process_id: processId });
  const runId = send('process.start', { process_id: processId, input: 'Use the local lookup.' }).result.id;
  const catalog = { id: 'local', name: 'Test', revision: 1, transport: 'stdio' as const, command: process.execPath, args: [resolve('tests/fixtures/mcp-discovery-server.mjs')] };
  const discovered = await discoverMcp(catalog); state.mcp_servers = [{ ...catalog, server_identity: discovered.identity, tools: discovered.tools }];
  const task = state.runs.find(run => run.id === runId)!.tasks[0];
  task.spec.skill_snapshots = [{ id: 'lookup', version: '1', name: 'Lookup', instructions: 'Use lookup.', required_tools: ['local/lookup'], content_hash: 'hash', imported_at: '2026-01-01T00:00:00Z' }];
  task.mcp_tool_snapshots = pinMcpToolSchemas(state, task.spec);
  for (let i = 0; i < 20 && state.runs.find(run => run.id === runId)!.tasks[0].status !== 'queued'; i++) tick(state, new Date(Date.now() + i * 1000));
  const statuses = [{ runner_kind: 'codex_cli' as const, name: 'fixture', detected: true, authenticated: true, version: 'fixture', message: 'fixture', checked_at: new Date().toISOString() }];
  state.cli!.runner_statuses = statuses;
  const store = {
    getState: async () => structuredClone(state), execute: async (command: LocalCommand) => applyCommand(state, command),
    claimCli: async (instance: string, ready: ('codex_cli' | 'claude_cli')[]) => claimCliInvocation(state, instance, ready),
    completeCli: async (result: CliResultRecord) => completeCliInvocation(state, result), recoverCli: async () => false,
    updateCliStatuses: async () => structuredClone(state), claimMcp: async (id: string) => claimMcpCall(state, id),
    cancelPreparedMcp: async (id: string) => { cancelPreparedMcpCall(state, id); },
    finishMcp: async (id: string, token: string, result: Parameters<typeof finishMcpCall>[3]) => { finishMcpCall(state, id, token, result); return structuredClone(state); },
  };
  let completed!: () => void; const finished = new Promise<void>(resolve => { completed = resolve; }); let endpointUrl = '';
  const runner = { probe: async () => statuses, run: async (request: CliRunnerRequest, _signal?: AbortSignal, endpoint?: { url: string; bearer: string }): Promise<CliResultRecord> => {
    assert.ok(endpoint); endpointUrl = endpoint.url;
    const client = new Client({ name: 'fixture-codex', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: { authorization: 'Bearer ' + endpoint.bearer } } }));
    const tools = await client.listTools(); const output = await client.callTool({ name: tools.tools[0].name, arguments: { query: 'fixture' } });
    assert.match(JSON.stringify(output), /Found: fixture/); await client.close(); completed();
    return { id: randomUUID(), invocation_id: request.invocation_id, run_id: request.run_id, task_run_id: request.task_run_id, runner_kind: request.runner_kind, dispatch_token: request.dispatch_token, status: 'succeeded', output: 'Fixture result', requested_model: null, reported_model: null, input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cache_write_tokens: null, reasoning_tokens: null, cost_estimate_usd: null, cost_basis: 'unavailable', session_id: null, recorded_at: new Date().toISOString(), duration_ms: 1, error: null, exit_code: 0, evidence_hash: 'a'.repeat(64) };
  } };
  const coordinator = createCliCoordinator(store as never, runner, { fixtureMcp: true });
  t.after(async () => { await coordinator.close(); });
  await coordinator.pump(); await finished; await coordinator.close();
  assert.equal(state.mcp_calls?.[0].status, 'succeeded'); assert.equal(state.cli_results?.length, 1);
  await assert.rejects(fetch(endpointUrl));
});
