import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, pinMcpToolSchemas, claimMcpCall, finishMcpCall, recoverMcpCalls, tick } from '../server/engine.js';
import { discoverMcp, executeMcpCall } from '../server/mcp-discovery.js';
import { resolve } from 'node:path';
import { seedState } from '../server/seed.js';
import type { LocalCommand, State } from '../src/shared.js';

const send = (state: State, type: LocalCommand['type'], payload: Record<string, unknown>) => applyCommand(state, { type, payload, idempotency_key: randomUUID() }).result.id;

test('task settlement waits for a tool outcome and cancellation preserves uncertainty', () => {
  const state = seedState();
  const runId = send(state, 'process.start', { process_id: state.processes[0].id, input: 'Explore' });
  const run = state.runs.find(item => item.id === runId)!;
  const task = run.tasks[0];
  task.status = 'settling';
  state.mcp_calls = [{ id: 'call', run_id: runId, task_run_id: task.id, server_id: 'server', server_revision: 1, tool_name: 'lookup', tool_id: 'server/lookup', schema_hash: 'hash', arguments: {}, status: 'dispatching', dispatch_token: 'token', created_at: new Date().toISOString() }];
  tick(state, new Date(Date.now() + 10000));
  assert.equal(task.status, 'settling');
  assert.match(task.blocker!, /unresolved MCP/);
  send(state, 'run.cancel', { run_id: runId });
  tick(state, new Date(Date.now() + 11000));
  assert.equal(state.runs.find(item => item.id === runId)!.status, 'reconciling');
  finishMcpCall(state, 'call', 'token', { status: 'succeeded', result: { ok: true } });
  tick(state, new Date(Date.now() + 12000));
  assert.equal(state.runs.find(item => item.id === runId)!.tasks[0].status, 'cancelled');
  assert.equal(state.mcp_calls![0].status, 'succeeded');
});

test('cancellation prevents prepared tool requests from being dispatched', () => {
  const state = seedState();
  const runId = send(state, 'process.start', { process_id: state.processes[0].id, input: 'Explore' });
  const taskId = state.runs.find(item => item.id === runId)!.tasks[0].id;
  state.mcp_calls = [{ id: 'call', run_id: runId, task_run_id: taskId, server_id: 'server', server_revision: 1, tool_name: 'lookup', tool_id: 'server/lookup', schema_hash: 'hash', arguments: {}, status: 'prepared', created_at: new Date().toISOString() }];
  send(state, 'run.cancel', { run_id: runId });
  tick(state, new Date(Date.now() + 10000));
  assert.equal(state.mcp_calls![0].status, 'cancelled');
  assert.throws(() => claimMcpCall(state, 'call'));
});

test('human acknowledgment retains uncertainty and prevents task success or replay', () => {
  const state = seedState();
  const runId = send(state, 'process.start', { process_id: state.processes[0].id, input: 'Explore' });
  const task = state.runs.find(item => item.id === runId)!.tasks[0]; task.status = 'settling';
  state.mcp_calls = [{ id: 'uncertain', run_id: runId, task_run_id: task.id, server_id: 'server', server_revision: 1, tool_name: 'lookup', tool_id: 'server/lookup', schema_hash: 'hash', arguments: {}, status: 'dispatching', dispatch_token: 'token', created_at: new Date().toISOString() }];
  recoverMcpCalls(state);
  assert.throws(() => send(state, 'mcp.call.resolve', { call_id: 'uncertain', reason: '' }), /reason/i);
  send(state, 'mcp.call.resolve', { call_id: 'uncertain', reason: 'Checked available server logs; outcome remains unknown.' });
  assert.equal(state.mcp_calls![0].status, 'resolved_unknown');
  assert.equal(state.mcp_calls![0].resolution?.reviewer, state.workspace.owner);
  assert.throws(() => claimMcpCall(state, 'uncertain'));
  assert.throws(() => finishMcpCall(state, 'uncertain', 'token', { status: 'succeeded', result: {} }), /different MCP outcome/);
  tick(state, new Date(Date.now() + 10000));
  assert.equal(state.runs.find(item => item.id === runId)!.tasks[0].status, 'failed');
});

test('acknowledging an uncertain tool result allows a requested cancellation to settle', () => {
  const state = seedState(); const runId = send(state, 'process.start', { process_id: state.processes[0].id, input: 'Explore' });
  const taskId = state.runs.find(item => item.id === runId)!.tasks[0].id;
  state.mcp_calls = [{ id: 'uncertain', run_id: runId, task_run_id: taskId, server_id: 'server', server_revision: 1, tool_name: 'lookup', tool_id: 'server/lookup', schema_hash: 'hash', arguments: {}, status: 'reconciling', dispatch_token: 'token', created_at: new Date().toISOString() }];
  send(state, 'run.cancel', { run_id: runId }); tick(state, new Date(Date.now() + 10000));
  assert.equal(state.runs.find(item => item.id === runId)!.status, 'reconciling');
  send(state, 'mcp.call.resolve', { call_id: 'uncertain', reason: 'Outcome could not be determined.' });
  tick(state, new Date(Date.now() + 12000));
  assert.equal(state.runs.find(item => item.id === runId)!.status, 'cancelled');
});

test('MCP preparation binds schema and arguments and rejects undeclared or invalid calls', () => {
  const state = seedState();
  const runId = send(state, 'process.start', { process_id: state.processes[0].id, input: 'Explore' });
  const task = state.runs.find(run => run.id === runId)!.tasks[0];
  state.mcp_servers = [{ id: 'server', name: 'Example', revision: 1, transport: 'http', url: 'http://127.0.0.1:1234/', server_identity: { name: 'Example', version: '1.0' }, tools: [{ name: 'lookup', description: '', schema_hash: 'schema-1', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } }] }];
  const request = { run_id: runId, task_run_id: task.id, server_id: 'server', tool_name: 'lookup', arguments: { query: 'test' } };
  assert.throws(() => send(state, 'mcp.call.prepare', request), /not actively running/);
  task.status = 'running';
  assert.throws(() => send(state, 'mcp.call.prepare', request), /declare/);
  task.spec.skill_snapshots = [{ id: 'test', version: '1.0.0', name: 'Test', instructions: 'Look up', required_tools: ['server/lookup'], content_hash: 'hash', imported_at: '2026-01-01T00:00:00.000Z' }];
  task.mcp_tool_snapshots = pinMcpToolSchemas(state, task.spec);
  const changed = structuredClone(state);
  changed.mcp_servers![0].tools![0].input_schema = { type: 'object' };
  assert.throws(() => send(changed, 'mcp.call.prepare', request), /snapshot/);
  assert.throws(() => send(state, 'mcp.call.prepare', { ...request, arguments: { query: 7 } }), /schema/);
  const id = send(state, 'mcp.call.prepare', request);
  const call = state.mcp_calls!.find(item => item.id === id)!;
  assert.equal(call.status, 'prepared');
  assert.equal(call.schema_hash, 'schema-1');
  assert.deepEqual(call.arguments, { query: 'test' });
});

test('MCP dispatch checks live policy, commits a single claim, and preserves uncertain calls on recovery', async () => {
  const state = seedState();
  const runId = send(state, 'process.start', { process_id: state.processes[0].id, input: 'Explore' });
  const task = state.runs.find(run => run.id === runId)!.tasks[0];
  task.status = 'running';
  const server = { id: 'local', name: 'Test', revision: 1, transport: 'stdio' as const, command: process.execPath, args: [resolve('tests/fixtures/mcp-discovery-server.mjs')] };
  const discovery = await discoverMcp(server);
  state.mcp_servers = [{ ...server, server_identity: discovery.identity, tools: discovery.tools }];
  task.spec.skill_snapshots = [{ id: 'test', version: '1.0.0', name: 'Test', instructions: 'Look up', required_tools: ['local/lookup'], content_hash: 'hash', imported_at: '2026-01-01T00:00:00.000Z' }];
  task.mcp_tool_snapshots = pinMcpToolSchemas(state, task.spec);
  const id = send(state, 'mcp.call.prepare', { run_id: runId, task_run_id: task.id, server_id: server.id, tool_name: 'lookup', arguments: { query: 'test' } });
  const stopped = structuredClone(state); stopped.runs.find(run => run.id === runId)!.tasks[0].status = 'settling';
  assert.throws(() => claimMcpCall(stopped, id), /no longer eligible/);
  state.scopes[0].constraints.denied_tool_ids = ['local/lookup'];
  assert.throws(() => claimMcpCall(structuredClone(state), id), /policy/i);
  state.scopes[0].constraints.denied_tool_ids = [];
  const claimed = claimMcpCall(state, id);
  assert.throws(() => claimMcpCall(state, id));
  const duplicateCatalog = await executeMcpCall({ ...claimed.server, args: [...claimed.server.args!, '--duplicate'] }, claimed.call);
  assert.equal(duplicateCatalog.status, 'failed');
  const result = await executeMcpCall(claimed.server, claimed.call);
  assert.equal(result.status, 'succeeded');
  finishMcpCall(state, id, claimed.call.dispatch_token!, result);
  assert.equal(state.mcp_calls!.find(call => call.id === id)?.status, 'succeeded');
  assert.equal(finishMcpCall(state, id, claimed.call.dispatch_token!, result), false);
  assert.throws(() => finishMcpCall(state, id, claimed.call.dispatch_token!, { status: 'failed', error: 'different' }));
  const id2 = send(state, 'mcp.call.prepare', { run_id: runId, task_run_id: task.id, server_id: server.id, tool_name: 'lookup', arguments: { query: 'again' } });
  claimMcpCall(state, id2);
  assert.equal(recoverMcpCalls(state), true);
  assert.equal(state.mcp_calls!.find(call => call.id === id2)?.status, 'reconciling');
  assert.throws(() => claimMcpCall(state, id2));
});
