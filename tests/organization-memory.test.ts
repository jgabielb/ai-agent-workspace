import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createStore } from '../server/store.js';
import { renderTaskPrompt } from '../server/goal-context.js';

test('human memory records preserve classification, evidence and parent sharing', async () => {
  const store = await createStore();
  try {
    const receipt = await store.execute({ type: 'memory.record', idempotency_key: randomUUID(), payload: {
      scope_id: 'scope-research', kind: 'assumption', content: '$500 per month is a working assumption.',
      evidence: 'CEO test research output', share_with_parent: true,
    } });
    const entry = (await store.getState()).organization_memory?.find(item => item.id === receipt.result.id);
    assert.equal(entry?.kind, 'assumption');
    assert.equal(entry?.evidence, 'CEO test research output');
    assert.equal(entry?.share_with_parent, true);
    await assert.rejects(store.execute({ type: 'memory.record', idempotency_key: randomUUID(), payload: {
      scope_id: 'scope-discovery', kind: 'decision', content: 'Invalid scope', evidence: 'Test', share_with_parent: true,
    } }));
  } finally { await store.close(); }
});

test('run captures the selected memory version and later revisions do not change its context', async () => {
  const store = await createStore();
  try {
    const command = (type: import('../src/shared.js').LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => store.execute({ type, payload, expected_revision, idempotency_key: randomUUID() });
    const recorded = await command('memory.record', { scope_id: 'scope-research', kind: 'assumption', content: '$500 is provisional', evidence: 'Research brief', share_with_parent: true });
    const memoryId = recorded.result.id;
    const process = structuredClone(recorded.state.processes[0]);
    process.owner_scope_id = 'scope-research';
    await command('process.save', { process }, process.revision);
    await command('process.publish', { process_id: process.id });
    const started = await command('process.start', { process_id: process.id, input: 'Explore', memory_ids: [memoryId] });
    const runId = started.result.id;
    await command('memory.revise', { id: memoryId, content: '$800 is provisional', evidence: 'Updated brief', share_with_parent: false, status: 'active' }, 1);
    await assert.rejects(command('memory.revise', { id: memoryId, content: 'Stale edit', evidence: 'Old', share_with_parent: true, status: 'active' }, 1));
    const state = await store.getState();
    const run = state.runs.find(item => item.id === runId)!;
    assert.equal(run.context_snapshot?.memory?.[0].content, '$500 is provisional');
    assert.equal(run.context_snapshot?.memory?.[0].version, 1);
    assert.match(renderTaskPrompt(run.tasks[0].context_snapshot!), /\$500 is provisional/);
    const next = await command('process.start', { process_id: process.id, input: 'Explore again', memory_ids: [memoryId] });
    assert.equal(next.state.runs.find(item => item.id === next.result.id)?.context_snapshot?.memory?.[0].version, 2);
  } finally { await store.close(); }
});

test('parent brief refreshes when shared memory is revised or retracted', async () => {
  const store = await createStore();
  try {
    const command = (type: import('../src/shared.js').LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => store.execute({ type, payload, expected_revision, idempotency_key: randomUUID() });
    const entry = await command('memory.record', { scope_id: 'scope-research', kind: 'finding', content: 'First evidence', evidence: 'Source', share_with_parent: true });
    const id = entry.result.id;
    let brief = entry.state.organization_briefs!.find(item => item.child_scope_id === 'scope-research')!;
    assert.equal(brief.parent_scope_id, 'scope-workspace');
    assert.equal(brief.entries[0].version, 1);
    assert.equal(brief.entries[0].excerpt, 'First evidence');
    const revised = await command('memory.revise', { id, content: 'Updated evidence', evidence: 'New source', status: 'active', share_with_parent: true }, 1);
    brief = revised.state.organization_briefs!.find(item => item.child_scope_id === 'scope-research')!;
    assert.equal(brief.entries[0].version, 2);
    assert.equal(brief.entries[0].excerpt, 'Updated evidence');
    const retracted = await command('memory.revise', { id, content: 'Updated evidence', evidence: 'New source', status: 'retracted', share_with_parent: true }, 2);
    brief = retracted.state.organization_briefs!.find(item => item.child_scope_id === 'scope-research')!;
    assert.deepEqual(brief.entries, []);
    assert.equal(brief.revision, 3);
  } finally { await store.close(); }
});
