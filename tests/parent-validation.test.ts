import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, tick } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import type { LocalCommand, State } from '../src/shared.js';

function send(state: State, type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) {
  return applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result;
}

test('parent human review gates downstream work and rejects changed output', () => {
  const state = seedState();
  const draft = structuredClone(state.processes[0]);
  draft.acceptance_rule = { version: 1, type: 'human' };
  send(state, 'process.save', { process: draft }, draft.revision);
  send(state, 'process.publish', { process_id: draft.id });
  const id = send(state, 'process.start', { process_id: draft.id, input: 'Test parent validation' }).id;
  let now = Date.now() + 3600000;
  for (let i = 0; i < 80 && !state.runs.find(run => run.id === id)!.approvals.some(item => item.status === 'pending'); i++) tick(state, new Date(now += 1000));
  const run = state.runs.find(item => item.id === id)!;
  const task = run.tasks[0];
  const approval = run.approvals.find(item => item.status === 'pending')!;
  assert.equal(task.status, 'awaiting_validation');
  assert.equal(run.tasks[1].status, 'pending');
  const output = task.output;
  task.output = 'Changed after review';
  assert.throws(() => send(state, 'approval.decide', { approval_id: approval.id, decision: 'approve', target_hash: approval.target_hash }));
  task.output = output;
  send(state, 'approval.decide', { approval_id: approval.id, decision: 'insufficient_evidence', comment: 'The source is missing.', target_hash: approval.target_hash });
  let current = state.runs.find(item => item.id === id)!;
  assert.equal(current.approvals.find(item => item.id === approval.id)?.status, 'pending');
  assert.equal(current.approvals.find(item => item.id === approval.id)?.evidence_notes?.[0].reason, 'The source is missing.');
  tick(state, new Date(now += 1000));
  current = state.runs.find(item => item.id === id)!;
  assert.equal(current.tasks[1].status, 'pending');
  send(state, 'approval.decide', { approval_id: approval.id, decision: 'approve', target_hash: approval.target_hash });
  for (let i = 0; i < 20 && state.runs.find(item => item.id === id)!.tasks[1].status === 'pending'; i++) tick(state, new Date(now += 1000));
  const updated = state.runs.find(item => item.id === id)!;
  assert.equal(updated.tasks[0].validations?.[0].verdict, 'accept');
  assert.notEqual(updated.tasks[1].status, 'pending');
});
