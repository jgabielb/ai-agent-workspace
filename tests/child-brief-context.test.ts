import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, tick } from '../server/engine.js';
import { renderTaskPrompt } from '../server/goal-context.js';
import { seedState } from '../server/seed.js';
import type { LocalCommand, State } from '../src/shared.js';

const send = (state: State, type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;

test('a parent process pins selected child briefs and enforces source memory policy', () => {
  const state = seedState(); const project = send(state, 'company.create_example', {});
  const flow = state.project_flows!.find(item => item.project_id === project)!;
  const process = state.processes.find(item => item.id === flow.process_ids[0])!;
  const owner = process.owner_scope_id!;
  const child = state.scopes.find(item => item.parent_id === owner && item.name === 'Research')!;
  const memoryId = send(state, 'memory.record', { scope_id: child.id, kind: 'assumption', content: '$500 per month is provisional.', evidence: 'Research notes', share_with_parent: true });
  assert.throws(() => send(state, 'process.start', { process_id: process.id, input: 'Test', child_brief_ids: ['scope-workspace'] }), /direct child/);
  const runId = send(state, 'process.start', { process_id: process.id, input: 'Test', child_brief_ids: [child.id] });
  const run = state.runs.find(item => item.id === runId)!;
  assert.equal(run.context_snapshot?.child_briefs?.[0].entries[0].version, 1);
  assert.match(renderTaskPrompt(run.tasks[0].context_snapshot!), /\$500 per month is provisional/);
  send(state, 'memory.revise', { id: memoryId, content: '$800 per month is provisional.', evidence: 'Updated notes', share_with_parent: true, status: 'active' }, 1);
  assert.equal(state.runs.find(item => item.id === runId)!.context_snapshot?.child_briefs?.[0].entries[0].version, 1);
  send(state, 'memory.revise', { id: memoryId, content: '$800 per month is provisional.', evidence: 'Updated notes', share_with_parent: false, status: 'active' }, 2);
  for (let i = 0; i < 4; i++) tick(state, new Date(Date.now() + 5000 + i * 1000));
  assert.match(state.runs.find(item => item.id === runId)!.tasks[0].blocker!, /no longer shared/);
  send(state, 'memory.revise', { id: memoryId, content: '$800 per month is provisional.', evidence: 'Updated notes', share_with_parent: true, status: 'active' }, 3);
  const scope = state.scopes.find(item => item.id === owner)!;
  send(state, 'policy.save', { scope_id: owner, constraints: { ...scope.constraints, denied_memory_ids: [memoryId] } }, scope.revision);
  assert.throws(() => send(state, 'process.start', { process_id: process.id, input: 'Test', child_brief_ids: [child.id] }), /excluded/);
});

test('a delayed flow cannot deliver a pinned child brief after sharing is revoked', () => {
  const state = seedState(); const project = send(state, 'company.create_example', {});
  const flow = state.project_flows!.find(item => item.project_id === project)!;
  const finalProcess = state.processes.find(item => item.id === flow.process_ids.at(-1))!;
  const child = state.scopes.find(item => item.parent_id === finalProcess.owner_scope_id && item.name === 'Research')!;
  const memoryId = send(state, 'memory.record', { scope_id: child.id, kind: 'finding', content: 'A shared finding.', evidence: 'Research notes', share_with_parent: true });
  const flowId = send(state, 'project_flow.start', { flow_id: flow.id, input: 'Explore', briefs_by_process: { [finalProcess.id]: [child.id] } });
  send(state, 'memory.revise', { id: memoryId, content: 'A shared finding.', evidence: 'Research notes', share_with_parent: false, status: 'active' }, 1);
  let now = Date.now() + 3600000;
  for (let i = 0; i < 250; i++) {
    tick(state, new Date(now += 1000));
    for (const run of [...state.runs]) for (const task of run.tasks) if (task.kind === 'human' && task.status === 'waiting_human' && !task.output) send(state, 'human.submit', { run_id: run.id, task_run_id: task.id, output: 'Proceed' });
    if (state.project_flow_runs!.find(item => item.id === flowId)?.blocker?.includes('no longer shared')) break;
  }
  const flowRun = state.project_flow_runs!.find(item => item.id === flowId)!;
  assert.match(flowRun.blocker!, /no longer shared/);
  assert.equal(flowRun.nodes.find(node => node.process_id === finalProcess.id)?.run_id, null);
});
