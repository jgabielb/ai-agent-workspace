import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import test from 'node:test';
import { createStore, type WorkspaceStore } from '../server/store.js';
import type { LocalCommand } from '../src/shared.js';

test('disk-backed team admission resumes after restart without duplicating workers or charges', async () => {
  const root = resolve('.test-data'); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, 'team-'));
  let store: WorkspaceStore | undefined;
  try {
    store = await createStore(directory);
    const send = (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => store!.execute({ type, payload, expected_revision, idempotency_key: randomUUID() });
    const initial = await store.getState(); const draft = structuredClone(initial.processes[0]);
    draft.tasks[0].team = { worker_agent_ids: [initial.agents[0].id], max_workers: 1, concurrency: 1, max_calls: 3, deadline_seconds: 600 };
    await send('process.save', { process: draft }, draft.revision);
    await send('process.publish', { process_id: draft.id });
    const runId = (await send('process.start', { process_id: draft.id, input: 'Test team recovery' })).result.id;
    let now = Date.now();
    for (let i = 0; i < 30 && !(await store.getState()).runs.find(run => run.id === runId)!.tasks[0].team_execution; i++) await store.advance(new Date(now += 1000));
    const before = await store.getState();
    const leaderBefore = before.runs.find(run => run.id === runId)!.tasks[0];
    assert.equal(leaderBefore.team_execution?.worker_ids.length, 1);
    const workerId = leaderBefore.team_execution!.worker_ids[0];
    await store.close(); store = undefined;
    store = await createStore(directory);
    for (let i = 0; i < 80; i++) {
      await store.advance(new Date(now += 1000));
      const current = await store.getState(); const run = current.runs.find(item => item.id === runId)!;
      const approval = run.approvals.find(item => item.status === 'pending');
      if (approval) await send('approval.decide', { approval_id: approval.id, decision: 'approve', target_hash: approval.target_hash });
      if (run.tasks[0].status === 'succeeded') break;
    }
    const after = await store.getState(); const run = after.runs.find(item => item.id === runId)!;
    assert.equal(run.tasks[0].status, 'succeeded');
    assert.deepEqual(run.tasks[0].team_execution?.worker_ids, [workerId]);
    assert.equal(run.tasks.filter(item => item.team_worker?.leader_task_run_id === run.tasks[0].id).length, 1);
    const entries = after.ledger.filter(item => item.run_id === runId);
    assert.equal(new Set(entries.map(item => item.invocation_id)).size, entries.length);
    assert.equal(entries.filter(item => item.task_run_id === run.tasks[0].id).length, 2);
    assert.equal(entries.filter(item => item.task_run_id === workerId).length, 1);
  } finally {
    if (store) await store.close();
    assert.ok(resolve(directory).startsWith(root + sep));
    await rm(directory, { recursive: true, force: true });
  }
});

test('authorized revision survives restart and preserves the failed worker and allowance', async () => {
  const root = resolve('.test-data'); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, 'team-revision-'));
  let store: WorkspaceStore | undefined;
  try {
    store = await createStore(directory);
    const send = (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => store!.execute({ type, payload, expected_revision, idempotency_key: randomUUID() });
    const initial = await store.getState(); const draft = structuredClone(initial.processes[0]);
    draft.tasks = draft.tasks.slice(0, 1); draft.edges = []; draft.tasks[0].constraints.require_approval = true;
    draft.tasks[0].team = { worker_agent_ids: [initial.agents[0].id], max_workers: 1, concurrency: 1, max_calls: 3, deadline_seconds: 600 };
    await send('process.save', { process: draft }, draft.revision); await send('process.publish', { process_id: draft.id });
    const runId = (await send('process.start', { process_id: draft.id, input: 'Test revised plan' })).result.id;
    let now = Date.now();
    for (let i = 0; i < 100; i++) {
      await store.advance(new Date(now += 1000));
      const run = (await store.getState()).runs.find(item => item.id === runId)!;
      const pending = run.approvals.find(item => item.status === 'pending' && run.tasks.find(task => task.id === item.task_run_id)?.team_worker);
      if (pending) await send('approval.decide', { approval_id: pending.id, decision: 'reject', target_hash: pending.target_hash });
      if (run.tasks[0].team_execution?.phase === 'blocked') break;
    }
    const blocked = (await store.getState()).runs.find(item => item.id === runId)!;
    assert.equal(blocked.tasks[0].team_execution?.phase, 'blocked');
    const leaderId = blocked.tasks[0].id; const workerId = blocked.tasks[0].team_execution!.worker_ids[0];
    await send('team.revise_plan', { run_id: runId, task_run_id: leaderId, worker_ids: [], reason: 'Proceed without the failed contribution.' });
    await store.close(); store = undefined; store = await createStore(directory);
    for (let i = 0; i < 100; i++) {
      await store.advance(new Date(now += 1000));
      const run = (await store.getState()).runs.find(item => item.id === runId)!;
      const approval = run.approvals.find(item => item.status === 'pending');
      if (approval) await send('approval.decide', { approval_id: approval.id, decision: 'approve', target_hash: approval.target_hash });
      if (run.status === 'succeeded') break;
    }
    const state = await store.getState(); const run = state.runs.find(item => item.id === runId)!;
    assert.equal(run.status, 'succeeded'); assert.equal(run.tasks.find(item => item.id === workerId)?.status, 'failed');
    assert.deepEqual(run.tasks[0].team_execution?.revisions?.[0].previous_worker_ids, [workerId]);
    assert.equal(run.tasks.filter(item => item.team_worker).length, 1);
    const entries = state.ledger.filter(item => item.run_id === runId);
    assert.equal(entries.length, 3); assert.equal(new Set(entries.map(item => item.invocation_id)).size, 3);
  } finally {
    if (store) await store.close();
    assert.ok(resolve(directory).startsWith(root + sep)); await rm(directory, { recursive: true, force: true });
  }
});
