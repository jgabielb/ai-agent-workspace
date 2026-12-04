import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, resolvePolicy, tick } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import { renderTaskPrompt } from '../server/goal-context.js';
import type { LocalCommand } from '../src/shared.js';

test('skill versions are immutable and importing does not change policies', () => {
  const state = seedState();
  const task = state.processes[0].tasks[0];
  const before = resolvePolicy(state, state.processes[0], task);
  const payload = { id: 'research-brief', version: '1.0.0', name: 'Research brief', instructions: '# Research\nUse cited evidence.', required_tools: ['example/search'] };
  const send = (value: Record<string, unknown>) => applyCommand(state, { type: 'skill.import', payload: value, idempotency_key: randomUUID() });
  send(payload);
  assert.equal(state.skills?.[0].instructions, payload.instructions);
  assert.deepEqual(state.skills?.[0].required_tools, ['example/search']);
  assert.deepEqual(resolvePolicy(state, state.processes[0], state.processes[0].tasks[0]), before);
  assert.equal(send(payload).changed, false);
  assert.throws(() => send({ ...payload, instructions: 'Changed' }));
  assert.throws(() => send({ ...payload, version: '1.0.1', required_tools: ['a', 'a'] }));
  send({ ...payload, version: '1.0.1', instructions: 'New version' });
  assert.equal(state.skills?.length, 2);
});

test('published task pins skill instructions and enforces skill and tool policies', () => {
  const state = seedState();
  const send = (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;
  send('skill.import', { id: 'brief', version: '1.0.0', name: 'Brief', instructions: 'First instructions', required_tools: [] });
  const draft = structuredClone(state.processes[0]);
  draft.tasks[0].skill_refs = [{ id: 'brief', version: '1.0.0' }];
  send('process.save', { process: draft }, draft.revision);
  send('process.publish', { process_id: draft.id });
  send('skill.import', { id: 'brief', version: '2.0.0', name: 'Brief', instructions: 'New instructions', required_tools: [] });
  const runId = send('process.start', { process_id: draft.id, input: 'Explore' });
  const task = state.runs.find(run => run.id === runId)!.tasks[0];
  assert.match(renderTaskPrompt(task.context_snapshot!), /First instructions/);
  assert.doesNotMatch(renderTaskPrompt(task.context_snapshot!), /New instructions/);
  const scope = state.scopes[0];
  send('policy.save', { scope_id: scope.id, constraints: { ...scope.constraints, denied_skill_ids: ['brief'] } }, scope.revision);
  assert.throws(() => send('process.start', { process_id: draft.id, input: 'Explore' }));
});

test('skill requiring tools is rejected before starting an unsupported route', () => {
  const state = seedState();
  const send = (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;
  send('skill.import', { id: 'lookup', version: '1.0.0', name: 'Lookup', instructions: 'Use lookup.', required_tools: ['server/lookup'] });
  const draft = structuredClone(state.processes[0]); draft.tasks[0].skill_refs = [{ id: 'lookup', version: '1.0.0' }];
  send('process.save', { process: draft }, draft.revision);
  send('process.publish', { process_id: draft.id });
  assert.throws(() => send('process.start', { process_id: draft.id, input: 'Explore' }), /cannot yet enforce/);
  assert.equal(state.runs.length, 0);
});

test('explicit simulated tool requests validate policy and schema without contacting the server', () => {
  const state = seedState();
  const send = (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;
  state.mcp_servers = [{ id: 'server', name: 'Fixture', revision: 1, transport: 'stdio', command: 'never-start-this-server', args: [], server_identity: { name: 'fixture', version: '1' }, tools: [{ name: 'lookup', description: '', schema_hash: 'fixture-hash', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } }] }];
  send('skill.import', { id: 'lookup', version: '1.0.0', name: 'Lookup', instructions: 'Use lookup.', required_tools: ['server/lookup'] });
  const draft = structuredClone(state.processes[0]); draft.tasks = draft.tasks.slice(0, 1); draft.edges = [];
  draft.tasks[0].skill_refs = [{ id: 'lookup', version: '1.0.0' }]; draft.tasks[0].simulation_tool_calls = [{ tool_id: 'server/lookup', arguments: { query: 4 } }];
  send('process.save', { process: draft }, draft.revision); send('process.publish', { process_id: draft.id });
  assert.throws(() => send('process.start', { process_id: draft.id, input: 'Explore' }), /schema/);
  const corrected = structuredClone(state.processes.find(process => process.id === draft.id)!); corrected.tasks[0].simulation_tool_calls![0].arguments = { query: 'test' };
  send('process.save', { process: corrected }, corrected.revision); send('process.publish', { process_id: draft.id });
  const runId = send('process.start', { process_id: draft.id, input: 'Explore' });
  const revoked = structuredClone(state); const scope = revoked.scopes[0];
  applyCommand(revoked, { type: 'policy.save', payload: { scope_id: scope.id, constraints: { ...scope.constraints, denied_tool_ids: ['server/lookup'] } }, expected_revision: scope.revision, idempotency_key: randomUUID() });
  let now = Date.now() + 1000;
  for (let i = 0; i < 50 && state.runs.find(run => run.id === runId)!.status !== 'succeeded'; i++) { tick(state, new Date(now += 1000)); tick(revoked, new Date(now)); }
  assert.equal(state.runs.find(run => run.id === runId)!.status, 'succeeded');
  assert.equal(state.mcp_calls?.length, 1); assert.equal(state.mcp_calls?.[0].status, 'simulated');
  assert.match(JSON.stringify(state.mcp_calls?.[0].result), /no MCP server was contacted/);
  assert.equal(revoked.mcp_calls?.length ?? 0, 0); assert.equal(revoked.runs.find(run => run.id === runId)!.tasks[0].status, 'blocked');
});

test('skill supporting files are pinned to task context and unsafe paths are rejected', () => {
  const state = seedState();
  const send = (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;
  const payload = { id: 'guide', version: '1.0.0', name: 'Guide', instructions: 'Read reference.', required_tools: [], files: [{ path: 'references/checklist.md', content: 'Verify source dates.' }] };
  send('skill.import', payload);
  assert.throws(() => send('skill.import', { ...payload, files: [{ path: '../secrets', content: 'invalid' }] }));
  assert.throws(() => send('skill.import', { ...payload, files: [{ path: 'references/checklist.md', content: 'Changed' }] }));
  const draft = structuredClone(state.processes[0]); draft.tasks[0].skill_refs = [{ id: 'guide', version: '1.0.0' }];
  send('process.save', { process: draft }, draft.revision);
  send('process.publish', { process_id: draft.id });
  const runId = send('process.start', { process_id: draft.id, input: 'Explore' });
  const context = state.runs.find(run => run.id === runId)!.tasks[0].context_snapshot!;
  assert.equal(context.skills?.[0].files?.[0].path, 'references/checklist.md');
  assert.match(renderTaskPrompt(context), /Verify source dates/);
});
