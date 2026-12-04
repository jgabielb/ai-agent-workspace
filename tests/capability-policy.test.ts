import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, resolvePolicy, tick } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import type { LocalCommand, State } from '../src/shared.js';

const send = (state: State, type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;

test('explicit ancestor memory reaches a team and revoked sharing stays denied for active and delayed work', () => {
  const state = seedState(); const project = send(state, 'company.create_example', {});
  const flow = state.project_flows!.find(item => item.project_id === project)!;
  const research = state.processes.find(item => item.id === flow.process_ids[1])!;
  const company = state.scopes.find(item => item.id === research.owner_scope_id)!.parent_id!;
  const decision = send(state, 'memory.record', { scope_id: company, kind: 'decision', content: 'CEO approved a lean SaaS direction.', evidence: 'Human-approved CEO decision', share_with_parent: false, share_with_descendants: true });
  const assumption = send(state, 'memory.record', { scope_id: company, kind: 'assumption', content: '$500/month is an assumption.', evidence: 'Planning estimate', share_with_parent: false, share_with_descendants: true });
  const privateId = send(state, 'memory.record', { scope_id: company, kind: 'finding', content: 'Private', evidence: 'Private source', share_with_parent: false });
  const sibling = state.processes.find(item => item.id === flow.process_ids[2])!.owner_scope_id!;
  const siblingId = send(state, 'memory.record', { scope_id: sibling, kind: 'finding', content: 'Sibling only', evidence: 'Private source', share_with_parent: false, share_with_descendants: true });
  assert.throws(() => send(state, 'process.start', { process_id: research.id, input: 'Explore', memory_ids: [privateId] }), /explicitly shared/);
  assert.throws(() => send(state, 'process.start', { process_id: research.id, input: 'Explore', memory_ids: [siblingId] }), /explicitly shared/);
  const runId = send(state, 'process.start', { process_id: research.id, input: 'Explore', memory_ids: [decision, assumption] });
  const captured = state.runs.find(run => run.id === runId)!.context_snapshot!.memory!;
  assert.equal(captured[0].kind, 'decision'); assert.equal(captured[1].kind, 'assumption'); assert.match(captured[1].content, /\$500/);
  const flowRunId = send(state, 'project_flow.start', { flow_id: flow.id, input: 'Build a lean company.', memory_by_process: { [research.id]: [decision] } });
  send(state, 'memory.revise', { id: decision, content: 'CEO approved a lean SaaS direction.', evidence: 'Human-approved CEO decision', status: 'active', share_with_parent: false, share_with_descendants: false }, 1);
  send(state, 'memory.revise', { id: decision, content: 'CEO approved a lean SaaS direction.', evidence: 'Human-approved CEO decision', status: 'active', share_with_parent: false, share_with_descendants: true }, 2);
  let now = Date.now() + 1000;
  for (let i = 0; i < 20; i++) tick(state, new Date(now += 1000));
  assert.ok(state.runs.find(run => run.id === runId)!.tasks[0].policy_snapshot.denied_memory_ids?.includes(decision));
  assert.equal(state.runs.find(run => run.id === runId)!.tasks[0].status, 'blocked');
  const waiting = state.project_flow_runs!.find(item => item.id === flowRunId)!;
  const ceo = state.runs.find(run => run.id === waiting.nodes[0].run_id)!;
  send(state, 'human.submit', { run_id: ceo.id, task_run_id: ceo.tasks[0].id, output: 'Proceed with the approved direction.' });
  for (let i = 0; i < 30; i++) tick(state, new Date(now += 1000));
  const blocked = state.project_flow_runs!.find(item => item.id === flowRunId)!;
  assert.equal(blocked.nodes[1].run_id, null); assert.match(blocked.blocker ?? '', /revoked/i);
});

test('capability allowlists intersect and denials accumulate across parent, process and task', () => {
  const state = seedState(); const process = state.processes[0]; const task = process.tasks[0];
  state.scopes[0].constraints.allowed_tool_ids = ['server/a', 'server/b'];
  state.scopes[0].constraints.denied_skill_ids = ['blocked-skill'];
  process.constraints.allowed_tool_ids = ['server/b', 'server/c'];
  task.constraints.denied_tool_ids = ['server/b'];
  task.constraints.allowed_skill_ids = ['blocked-skill', 'other-skill'];
  const policy = resolvePolicy(state, process, task);
  assert.deepEqual(policy.allowed_tool_ids, ['server/b']);
  assert.deepEqual(policy.denied_tool_ids, ['server/b']);
  assert.ok(policy.denied_skill_ids?.includes('blocked-skill'));
  assert.ok(policy.provenance.some(entry => entry.rule === 'allowed_tool_ids'));
});

test('memory denied by a task policy cannot enter a new run and revocation narrows active runs', () => {
  const state = seedState();
  const memory = send(state, 'memory.record', { scope_id: 'scope-research', kind: 'finding', content: 'Finding', evidence: 'Source', share_with_parent: false });
  const draft = structuredClone(state.processes[0]); draft.owner_scope_id = 'scope-research';
  send(state, 'process.save', { process: draft }, draft.revision);
  send(state, 'process.publish', { process_id: draft.id });
  const id = send(state, 'process.start', { process_id: draft.id, input: 'Explore', memory_ids: [memory] });
  const scope = state.scopes.find(item => item.id === 'scope-research')!;
  send(state, 'policy.save', { scope_id: scope.id, constraints: { ...scope.constraints, denied_memory_ids: [memory] } }, scope.revision);
  assert.throws(() => send(state, 'process.start', { process_id: draft.id, input: 'Explore', memory_ids: [memory] }));
  tick(state, new Date(Date.now() + 3600000));
  tick(state, new Date(Date.now() + 3601000));
  const task = state.runs.find(run => run.id === id)!.tasks[0];
  assert.equal(task.status, 'blocked');
  assert.match(task.blocker!, /memory/i);
  const updated = state.scopes.find(item => item.id === scope.id)!;
  send(state, 'policy.save', { scope_id: scope.id, constraints: { ...updated.constraints, denied_memory_ids: [] } }, updated.revision);
  tick(state, new Date(Date.now() + 3605000));
  assert.equal(state.runs.find(run => run.id === id)!.tasks[0].status, 'blocked');
});
