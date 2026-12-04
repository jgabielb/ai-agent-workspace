import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, tick } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import type { LocalCommand, State } from '../src/shared.js';

const send = (state: State, type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;

test('simulated agent validator records a separate call before releasing a task', () => {
  const state = seedState(); const draft = structuredClone(state.processes[0]); const validator = state.agents[1];
  draft.acceptance_rule = { type: 'agent', version: 1, agent_id: validator.id, rubric: 'Check accuracy and evidence.' };
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Explore' });
  let now = Date.now() + 1000;
  for (let i = 0; i < 80 && state.runs.find(item => item.id === runId)!.tasks[0].status !== 'succeeded'; i++) tick(state, new Date(now += 1000));
  const run = state.runs.find(item => item.id === runId)!; const task = run.tasks[0];
  const reviewer = run.tasks.find(item => item.id === task.validation_executor?.validator_task_run_id)!;
  assert.equal(task.status, 'succeeded'); assert.equal(reviewer.status, 'succeeded');
  assert.equal(reviewer.validates_task_run_id, task.id);
  assert.match(reviewer.input_summary, /Candidate output:/);
  assert.match(task.validations![0].reason, /Synthetic validator/);
  assert.ok(state.ledger.some(entry => entry.task_run_id === reviewer.id));
  assert.equal(run.tasks.filter(item => item.validates_task_run_id === task.id).length, 1);
});

test('a validator denied model access cannot release the task', () => {
  const state = seedState(); const draft = structuredClone(state.processes[0]);
  const validator = structuredClone(state.agents[1]); validator.id = 'validator-only'; validator.constraints.denied_actions = ['model.invoke']; state.agents.push(validator);
  draft.acceptance_rule = { type: 'agent', version: 1, agent_id: validator.id, rubric: 'Check evidence.' };
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Explore' }); let now = Date.now() + 1000;
  for (let i = 0; i < 40 && !state.runs.find(item => item.id === runId)!.tasks.some(task => task.validates_task_run_id && task.status === 'blocked'); i++) tick(state, new Date(now += 1000));
  const run = state.runs.find(item => item.id === runId)!;
  assert.equal(run.tasks[0].status, 'settling');
  assert.equal(run.tasks.find(task => task.validates_task_run_id)?.status, 'blocked');
  assert.equal(run.tasks[1].attempts.length, 0);
});

test('a restored validation admission is not duplicated', () => {
  let state = seedState(); const draft = structuredClone(state.processes[0]); const validator = state.agents[1];
  draft.acceptance_rule = { type: 'agent', version: 1, agent_id: validator.id, rubric: 'Check the result.' };
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Explore' }); let now = Date.now() + 1000;
  for (let i = 0; i < 50 && !state.runs.find(item => item.id === runId)!.tasks[0].validation_executor; i++) tick(state, new Date(now += 1000));
  const reviewerId = state.runs.find(item => item.id === runId)!.tasks[0].validation_executor!.validator_task_run_id;
  state = structuredClone(state);
  for (let i = 0; i < 70 && state.runs.find(item => item.id === runId)!.tasks[0].status !== 'succeeded'; i++) tick(state, new Date(now += 1000));
  const run = state.runs.find(item => item.id === runId)!;
  assert.equal(run.tasks[0].status, 'succeeded');
  assert.equal(run.tasks[0].validation_executor?.validator_task_run_id, reviewerId);
  assert.equal(run.tasks.filter(task => task.validates_task_run_id === run.tasks[0].id).length, 1);
  assert.equal(state.ledger.filter(entry => entry.task_run_id === reviewerId).length, 1);
});
