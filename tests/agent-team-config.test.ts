import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, teamCliReservations, tick } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import type { LocalCommand, State } from '../src/shared.js';

const send = (state: State, type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result;

test('team configuration is validated, published with pinned workers, and runs a simulated worker and synthesis', () => {
  const state = seedState(); const draft = structuredClone(state.processes[0]);
  const worker = state.agents.find(agent => state.models.some(model => model.id === agent.model_id && model.mode === 'simulated'))!;
  draft.tasks[0].team = { worker_agent_ids: [worker.id], max_workers: 2, concurrency: 3, max_calls: 4, deadline_seconds: 600 };
  assert.throws(() => send(state, 'process.save', { process: draft }, draft.revision), /team limits/i);
  draft.tasks[0].team.concurrency = 2;
  send(state, 'process.save', { process: draft }, draft.revision);
  send(state, 'process.publish', { process_id: draft.id });
  const published = state.processes.find(item => item.id === draft.id)!.versions.at(-1)!;
  assert.equal(published.tasks[0].team?.worker_snapshots?.[0].name, worker.name);
  state.agents.find(agent => agent.id === worker.id)!.name = 'Changed after publishing';
  assert.notEqual(published.tasks[0].team?.worker_snapshots?.[0].name, 'Changed after publishing');
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Test' }).id;
  let now = Date.now() + 1000;
  for (let i = 0; i < 120 && state.runs.find(item => item.id === runId)!.tasks[0].status !== 'succeeded'; i++) {
    tick(state, new Date(now += 1000));
    const pending = state.runs.find(item => item.id === runId)!.approvals.find(item => item.status === 'pending');
    if (pending) send(state, 'approval.decide', { approval_id: pending.id, decision: 'approve', target_hash: pending.target_hash });
  }
  const run = state.runs.find(item => item.id === runId)!;
  const leader = run.tasks[0];
  assert.equal(leader.status, 'succeeded');
  assert.equal(leader.team_execution?.phase, 'complete');
  assert.equal(leader.team_execution?.worker_ids.length, 1);
  assert.equal(run.tasks.find(task => task.id === leader.team_execution!.worker_ids[0])?.status, 'succeeded');
  assert.match(leader.output!, /SIMULATED TEAM SYNTHESIS/);
  assert.equal(leader.attempts.flatMap(attempt => attempt.invocations).length, 2);
});

test('a restarted simulated team retains its worker admission and cancellation reaches the worker', () => {
  let state = seedState(); const draft = structuredClone(state.processes[0]);
  const worker = state.agents[0];
  draft.tasks[0].team = { worker_agent_ids: [worker.id], max_workers: 1, concurrency: 1, max_calls: 3, deadline_seconds: 600 };
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Test' }).id;
  let now = Date.now() + 1000;
  for (let i = 0; i < 30 && !state.runs.find(item => item.id === runId)!.tasks[0].team_execution; i++) tick(state, new Date(now += 1000));
  const admitted = state.runs.find(item => item.id === runId)!.tasks[0].team_execution!;
  assert.equal(admitted.worker_ids.length, 1);
  const workerId = admitted.worker_ids[0];
  state = structuredClone(state);
  for (let i = 0; i < 2; i++) tick(state, new Date(now += 1000));
  assert.deepEqual(state.runs.find(item => item.id === runId)!.tasks[0].team_execution!.worker_ids, [workerId]);
  send(state, 'run.cancel', { run_id: runId });
  for (let i = 0; i < 20 && state.runs.find(item => item.id === runId)!.status !== 'cancelled'; i++) tick(state, new Date(now += 1000));
  const run = state.runs.find(item => item.id === runId)!;
  assert.equal(run.status, 'cancelled');
  assert.equal(run.tasks.find(item => item.id === workerId)!.status, 'cancelled');
});

test('team CLI reservations decrease only as worker and synthesis calls are prepared', () => {
  const state = seedState(); const draft = structuredClone(state.processes[0]);
  draft.tasks[0].team = { worker_agent_ids: [state.agents[0].id], max_workers: 1, concurrency: 1, max_calls: 3, deadline_seconds: 600 };
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Test' }).id;
  let now = Date.now() + 1000;
  for (let i = 0; i < 30 && !state.runs.find(item => item.id === runId)!.tasks[0].team_execution; i++) tick(state, new Date(now += 1000));
  const run = state.runs.find(item => item.id === runId)!; const leader = run.tasks[0];
  const planning = leader.attempts[0].invocations[0]; planning.runner_kind = 'claude_cli';
  assert.equal(teamCliReservations(run), 2);
  assert.equal(teamCliReservations(run, leader.id), 0);
  for (let i = 0; i < 10 && !run.tasks.find(item => item.team_worker)?.attempts.length; i++) tick(state, new Date(now += 1000));
  const worker = run.tasks.find(item => item.team_worker)!;
  worker.attempts[0].invocations[0].runner_kind = 'claude_cli';
  assert.equal(teamCliReservations(run), 1);
  leader.attempts.push({ id: 'synthesis', number: 2, status: 'active', started_at: new Date(now).toISOString(), ended_at: null, error: null, invocations: [{ ...structuredClone(planning), id: 'synthesis-call', status: 'prepared' }] });
  assert.equal(teamCliReservations(run), 0);
});

test('a required rejected worker blocks synthesis until an authorized retry succeeds', () => {
  const state = seedState(); const draft = structuredClone(state.processes[0]);
  draft.tasks[0].constraints.require_approval = true;
  draft.tasks[0].team = { worker_agent_ids: [state.agents[0].id], max_workers: 1, concurrency: 1, max_calls: 4, deadline_seconds: 600 };
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Test' }).id;
  let now = Date.now() + 1000;
  let rejected = false;
  for (let i = 0; i < 80 && state.runs.find(item => item.id === runId)!.tasks[0].team_execution?.phase !== 'blocked'; i++) {
    tick(state, new Date(now += 1000));
    const run = state.runs.find(item => item.id === runId)!;
    const pending = run.approvals.find(item => item.status === 'pending' && run.tasks.find(task => task.id === item.task_run_id)?.team_worker);
    if (pending) { send(state, 'approval.decide', { approval_id: pending.id, decision: 'reject', target_hash: pending.target_hash }); rejected = true; }
  }
  assert.equal(rejected, true);
  let run = state.runs.find(item => item.id === runId)!; let worker = run.tasks.find(item => item.team_worker)!;
  assert.equal(worker.status, 'failed'); assert.equal(run.tasks[0].team_execution?.phase, 'blocked');
  assert.equal(run.tasks[0].attempts.length, 1);
  const id = worker.id;
  const revised = structuredClone(state);
  assert.throws(() => send(revised, 'team.revise_plan', { run_id: runId, task_run_id: run.tasks[0].id, worker_ids: [id], reason: 'Proceed' }), /successful/);
  const revoked = structuredClone(state);
  const revokedScope = revoked.scopes.find(item => item.id === 'scope-research')!;
  const originalConstraints = structuredClone(revokedScope.constraints);
  send(revoked, 'policy.save', { scope_id: revokedScope.id, constraints: { ...originalConstraints, denied_actions: [...originalConstraints.denied_actions, 'model.invoke'] } }, revokedScope.revision);
  const currentScope = revoked.scopes.find(item => item.id === revokedScope.id)!;
  send(revoked, 'policy.save', { scope_id: currentScope.id, constraints: originalConstraints }, currentScope.revision);
  assert.throws(() => send(revoked, 'team.revise_plan', { run_id: runId, task_run_id: run.tasks[0].id, worker_ids: [], reason: 'Proceed' }), /policy/i);
  const revisedLeader = revised.runs.find(item => item.id === runId)!.tasks[0];
  revisedLeader.spec.team!.max_calls = 2;
  assert.throws(() => send(revised, 'team.revise_plan', { run_id: runId, task_run_id: revisedLeader.id, worker_ids: [], reason: 'Proceed' }), /allowance/);
  revisedLeader.spec.team!.max_calls = 4;
  send(revised, 'team.revise_plan', { run_id: runId, task_run_id: run.tasks[0].id, worker_ids: [], reason: 'Proceed with the evidence already available.' });
  let revisedNow = now;
  for (let i = 0; i < 100 && revised.runs.find(item => item.id === runId)!.tasks[0].status !== 'succeeded'; i++) {
    tick(revised, new Date(revisedNow += 1000));
    const candidate = revised.runs.find(item => item.id === runId)!;
    const approval = candidate.approvals.find(item => item.status === 'pending');
    if (approval) send(revised, 'approval.decide', { approval_id: approval.id, decision: 'approve', target_hash: approval.target_hash });
  }
  const revisedRun = revised.runs.find(item => item.id === runId)!;
  assert.equal(revisedRun.tasks[0].status, 'succeeded');
  assert.match(revisedRun.tasks[0].output!, /Parent-authorized revised plan/);
  assert.deepEqual(revisedRun.tasks[0].team_execution?.revisions?.[0].previous_worker_ids, [id]);
  assert.deepEqual(revisedRun.tasks[0].team_execution?.revisions?.[0].retained_worker_ids, []);
  assert.equal(revisedRun.tasks.find(item => item.id === id)?.status, 'failed');
  for (let i = 0; i < 100 && !['succeeded', 'failed'].includes(revised.runs.find(item => item.id === runId)!.status); i++) {
    tick(revised, new Date(revisedNow += 1000));
    const approval = revised.runs.find(item => item.id === runId)!.approvals.find(item => item.status === 'pending');
    if (approval) send(revised, 'approval.decide', { approval_id: approval.id, decision: 'approve', target_hash: approval.target_hash });
  }
  assert.equal(revised.runs.find(item => item.id === runId)!.status, 'succeeded');
  run.tasks[0].spec.team!.max_calls = 3;
  assert.throws(() => send(state, 'team.retry_worker', { run_id: runId, task_run_id: id }), /allowance/);
  run.tasks[0].spec.team!.max_calls = 4;
  state.scopes.find(item => item.id === 'scope-research')!.constraints.denied_actions.push('task.spawn');
  assert.throws(() => send(state, 'team.retry_worker', { run_id: runId, task_run_id: id }), /policy/i);
  state.scopes.find(item => item.id === 'scope-research')!.constraints.denied_actions = [];
  send(state, 'team.retry_worker', { run_id: runId, task_run_id: id });
  assert.throws(() => send(state, 'team.retry_worker', { run_id: runId, task_run_id: id }), /not eligible/);
  for (let i = 0; i < 100 && state.runs.find(item => item.id === runId)!.tasks[0].status !== 'succeeded'; i++) {
    tick(state, new Date(now += 1000)); run = state.runs.find(item => item.id === runId)!;
    const pending = run.approvals.find(item => item.status === 'pending');
    if (pending) send(state, 'approval.decide', { approval_id: pending.id, decision: 'approve', target_hash: pending.target_hash });
  }
  run = state.runs.find(item => item.id === runId)!; worker = run.tasks.find(item => item.id === id)!;
  assert.equal(worker.status, 'succeeded'); assert.equal(worker.attempts.length, 2);
  assert.equal(run.tasks[0].status, 'succeeded'); assert.match(run.tasks[0].output!, /SIMULATED TEAM SYNTHESIS/);
  assert.equal(run.tasks.filter(item => item.team_worker).length, 1);
});

test('team rework refines the synthesis using the original workers and shared allowance', () => {
  const state = seedState(); const draft = structuredClone(state.processes[0]);
  draft.tasks = draft.tasks.slice(0, 1); draft.edges = [];
  draft.tasks[0].constraints.require_approval = true;
  draft.tasks[0].team = { worker_agent_ids: [state.agents[0].id], max_workers: 1, concurrency: 1, max_calls: 4, deadline_seconds: 600 };
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Test team rework' }).id;
  let now = Date.now() + 1000; let requested = false;
  for (let i = 0; i < 100 && state.runs.find(item => item.id === runId)!.status !== 'succeeded'; i++) {
    tick(state, new Date(now += 1000));
    const run = state.runs.find(item => item.id === runId)!;
    const pending = run.approvals.find(item => item.status === 'pending');
    if (!pending) continue;
    const target = run.tasks.find(task => task.id === pending.task_run_id)!;
    if (!target.team_worker && !requested) {
      send(state, 'approval.decide', { approval_id: pending.id, decision: 'request_changes', target_hash: pending.target_hash, comment: 'Clarify the risk.' }); requested = true;
    } else send(state, 'approval.decide', { approval_id: pending.id, decision: 'approve', target_hash: pending.target_hash });
  }
  const run = state.runs.find(item => item.id === runId)!; const leader = run.tasks[0];
  assert.equal(requested, true); assert.equal(leader.status, 'succeeded');
  assert.equal(run.tasks.filter(task => task.team_worker).length, 1);
  assert.equal(leader.attempts.flatMap(attempt => attempt.invocations).length, 3);
  assert.equal(leader.attempts.at(-1)?.context_snapshot?.team_protocol?.phase, 'synthesis');
  assert.equal(leader.attempts.at(-1)?.context_snapshot?.review_feedback, 'Clarify the risk.');
  assert.match(leader.output!, /SIMULATED TEAM SYNTHESIS/);
});
