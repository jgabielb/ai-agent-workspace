import assert from 'node:assert/strict';
import test from 'node:test';
import { admitTeamPlan, teamPlanningInstructions } from '../server/team-plan.js';
import { seedState } from '../server/seed.js';
import { applyCommand, previewTeamAdmission } from '../server/engine.js';
import { randomUUID } from 'node:crypto';
import { createTaskContext, renderTaskPrompt } from '../server/goal-context.js';

test('team admission captures only selected inputs and reserves synthesis allowance', () => {
  const agent = seedState().agents[0];
  const config = { worker_agent_ids: [agent.id], worker_snapshots: [agent], max_workers: 3, concurrency: 2, max_calls: 4, deadline_seconds: 60 };
  const inputs = [{ id: 'one', label: 'Research', content: 'selected' }, { id: 'two', label: 'Private', content: 'not selected' }];
  const raw = JSON.stringify({ action: 'delegate', workers: [{ agent_id: agent.id, question: 'Check assumptions', input_ids: ['one'], required: true }] });
  const result = admitTeamPlan(raw, config, inputs, 1, 3);
  assert.deepEqual(result.workers[0].inputs.map(item => item.content), ['selected']);
  assert.equal(result.calls_reserved, 2);
  inputs[0].content = 'Changed';
  assert.equal(result.workers[0].inputs[0].content, 'selected');
  assert.equal(result.plan_hash.length, 64);
  assert.doesNotMatch(teamPlanningInstructions(config, inputs), /not selected/);
  assert.throws(() => admitTeamPlan(raw, { ...config, max_calls: 2 }, inputs, 1, 3), /synthesis/);
  assert.throws(() => admitTeamPlan(raw, config, inputs, 1, 0), /allowance/);
});

test('team admission rejects malformed plans and invented authority', () => {
  const agent = seedState().agents[0];
  const config = { worker_agent_ids: [agent.id], worker_snapshots: [agent], max_workers: 2, concurrency: 1, max_calls: 5, deadline_seconds: 60 };
  const worker = { agent_id: agent.id, question: 'Review', input_ids: ['one'], required: true };
  const inputs = [{ id: 'one', label: 'Input', content: 'evidence' }];
  assert.throws(() => admitTeamPlan('not json', config, inputs, 1, 2), /JSON/);
  assert.throws(() => admitTeamPlan(JSON.stringify({ action: 'delegate', workers: [{ ...worker, agent_id: 'unknown' }] }), config, inputs, 1, 2), /ineligible/);
  assert.throws(() => admitTeamPlan(JSON.stringify({ action: 'delegate', workers: [{ ...worker, input_ids: ['missing'] }] }), config, inputs, 1, 2), /unavailable input/);
  assert.throws(() => admitTeamPlan(JSON.stringify({ action: 'delegate', workers: [{ ...worker, nested_team: true }] }), config, inputs, 1, 2), /schema/);
  const finished = admitTeamPlan(JSON.stringify({ action: 'finish', output: 'Done' }), config, inputs, 1, 0);
  assert.equal(finished.calls_reserved, 0);
  const noWorkers = admitTeamPlan(JSON.stringify({ action: 'delegate', workers: [] }), config, inputs, 1, 0);
  assert.equal(noWorkers.workers.length, 0); assert.equal(noWorkers.calls_reserved, 1);
  assert.throws(() => admitTeamPlan(JSON.stringify({ action: 'delegate', workers: [] }), { ...config, max_calls: 1 }, inputs, 1, 0), /synthesis/);
});

test('team admission intersects worker policy with the leader policy', () => {
  const state = seedState();
  const runId = applyCommand(state, { type: 'process.start', payload: { process_id: state.processes[0].id, input: 'Explore' }, idempotency_key: randomUUID() }).result.id;
  const run = state.runs.find(item => item.id === runId)!; const parent = run.tasks[0];
  const worker = structuredClone(state.agents[1]);
  parent.spec.team = { worker_agent_ids: [worker.id], worker_snapshots: [worker], max_workers: 2, concurrency: 1, max_calls: 4, deadline_seconds: 60 };
  const plan = JSON.stringify({ action: 'delegate', workers: [{ agent_id: worker.id, question: 'Review', input_ids: ['input'], required: true }] });
  const inputs = [{ id: 'input', label: 'Goal', content: 'Evidence' }];
  const admitted = previewTeamAdmission(state, run, parent, plan, inputs, 1);
  assert.equal(admitted.policies.length, 1);
  assert.ok(admitted.policies[0].allowed_model_ids.includes(worker.model_id));
  parent.spec.team.worker_snapshots![0].constraints.denied_actions = ['model.invoke'];
  assert.throws(() => previewTeamAdmission(state, run, parent, plan, inputs, 1), /not permitted|denied/i);
  parent.spec.team.worker_snapshots![0].constraints.denied_actions = [];
  parent.policy_snapshot.denied_actions = ['task.spawn'];
  assert.throws(() => previewTeamAdmission(state, run, parent, plan, inputs, 1), /delegate/);
  assert.equal(previewTeamAdmission(state, run, parent, JSON.stringify({ action: 'finish', output: 'Done' }), inputs, 1).workers.length, 0);
});

test('leader planning and synthesis prompts pin distinct, inspectable contexts', () => {
  const state = seedState();
  const runId = applyCommand(state, { type: 'process.start', payload: { process_id: state.processes[0].id, input: 'Explore' }, idempotency_key: randomUUID() }).result.id;
  const run = state.runs.find(item => item.id === runId)!; const spec = structuredClone(run.tasks[0].spec);
  const agent = state.agents[1];
  spec.team = { worker_agent_ids: [agent.id], worker_snapshots: [structuredClone(agent)], max_workers: 1, concurrency: 1, max_calls: 3, deadline_seconds: 60 };
  const planning = createTaskContext(run.context_snapshot!, spec, 'Evidence', null, false, 'planning');
  const synthesis = createTaskContext(run.context_snapshot!, spec, 'Worker result', null, false, 'synthesis');
  assert.match(renderTaskPrompt(planning), /TEAM PLANNING/);
  assert.match(renderTaskPrompt(planning), /task-input/);
  assert.match(renderTaskPrompt(synthesis), /TEAM SYNTHESIS/);
  assert.notEqual(planning.context_hash, synthesis.context_hash);
  spec.team.worker_snapshots![0].name = 'changed';
  assert.equal(planning.team_protocol!.workers[0].name, agent.name);
});
