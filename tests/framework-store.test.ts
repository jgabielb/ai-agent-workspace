import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import test from 'node:test';
import { createStore, type WorkspaceStore } from '../server/store.js';
import type { LocalCommand } from '../src/shared.js';

test('activity-bound review retains its evidence and decision target after restart', async () => {
  const root = resolve('.test-data'); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, 'framework-'));
  let store: WorkspaceStore | undefined;
  try {
    store = await createStore(directory);
    const send = (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => store!.execute({ type, payload, expected_revision, idempotency_key: randomUUID() });
    const initial = await store.getState(); const draft = structuredClone(initial.processes[0]);
    draft.owner_scope_id = 'scope-research'; draft.tasks = draft.tasks.slice(0, 2);
    draft.edges = [{ id: randomUUID(), source: draft.tasks[0].id, target: draft.tasks[1].id }];
    const activityId = draft.tasks[0].id;
    await send('process.save', { process: draft }, draft.revision); await send('process.publish', { process_id: draft.id });
    const manifest = { id: 'restart-method', version: '1.0.0', name: 'Restart method', description: 'Review an activity.', roles: [{ id: 'research', name: 'Research' }], stages: [{ id: 'stage', name: 'Review stage', role_id: 'research', artifacts: ['Result'], metrics: [], skills: [], acceptance: 'Review the activity result.' }] };
    await send('framework.import', { manifest });
    await send('framework.adopt', { project_id: draft.project_id, framework_id: manifest.id, version: manifest.version, role_bindings: { research: 'scope-research' }, stage_bindings: { stage: draft.id }, stage_activity_bindings: { stage: activityId } }, 0);
    const flowId = (await send('project_flow.save', { flow: { project_id: draft.project_id, name: 'Activity flow', process_ids: [draft.id], edges: [] } })).result.id;
    const runId = (await send('project_flow.start', { flow_id: flowId, input: 'Review the result.' })).result.id;
    let now = Date.now();
    for (let i = 0; i < 100; i++) {
      await store.advance(new Date(now += 1000));
      const state = await store.getState(); const flow = state.project_flow_runs!.find(item => item.id === runId)!;
      const process = state.runs.find(item => item.id === flow.nodes[0].run_id);
      const approval = process?.approvals.find(item => item.status === 'pending');
      if (approval) await send('approval.decide', { approval_id: approval.id, decision: 'approve', target_hash: approval.target_hash });
      if (flow.nodes[0].validation?.status === 'pending') break;
    }
    const before = (await store.getState()).project_flow_runs!.find(item => item.id === runId)!;
    const validation = before.nodes[0].validation!;
    assert.equal(validation.status, 'pending'); assert.equal(validation.framework_stages?.[0].activity_task_id, activityId);
    await store.close(); store = undefined; store = await createStore(directory);
    const restored = (await store.getState()).project_flow_runs!.find(item => item.id === runId)!;
    assert.equal(restored.nodes[0].validation?.target_hash, validation.target_hash);
    assert.equal(restored.nodes[0].validation?.framework_stages?.[0].activity_task_id, activityId);
    await send('project_flow.validate', { flow_run_id: runId, process_id: draft.id, target_hash: validation.target_hash, decision: 'accept', reason: 'Reviewed the bound activity.' });
    assert.equal((await store.getState()).project_flow_runs!.find(item => item.id === runId)!.nodes[0].validation?.status, 'accepted');
  } finally {
    if (store) await store.close();
    assert.ok(resolve(directory).startsWith(root + sep)); await rm(directory, { recursive: true, force: true });
  }
});
