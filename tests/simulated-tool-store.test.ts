import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import test from 'node:test';
import { createStore, type WorkspaceStore } from '../server/store.js';
import type { LocalCommand } from '../src/shared.js';

test('a simulated tool call survives restart without contacting a server or duplicating usage', async () => {
  const root = resolve('.test-data'); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, 'simulated-tool-'));
  let store: WorkspaceStore | undefined;
  try {
    store = await createStore(directory);
    const send = (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => store!.execute({ type, payload, expected_revision, idempotency_key: randomUUID() });
    const created = await send('mcp.server.save', { name: 'Synthetic catalog', transport: 'stdio', command: 'never-start-this-server', args: [] });
    const serverId = created.result.id;
    await store.recordMcpDiscovery(serverId, 1, { identity: { name: 'synthetic', version: '1' }, tools: [{ name: 'lookup', description: '', schema_hash: 'fixture-hash', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } }] });
    const toolId = `${serverId}/lookup`;
    await send('skill.import', { id: 'lookup', version: '1.0.0', name: 'Lookup', instructions: 'Use lookup.', required_tools: [toolId] });
    const state = await store.getState(); const draft = structuredClone(state.processes[0]);
    draft.tasks = draft.tasks.slice(0, 1); draft.edges = [];
    draft.tasks[0].skill_refs = [{ id: 'lookup', version: '1.0.0' }];
    draft.tasks[0].simulation_tool_calls = [{ tool_id: toolId, arguments: { query: 'example' } }];
    await send('process.save', { process: draft }, draft.revision); await send('process.publish', { process_id: draft.id });
    const runId = (await send('process.start', { process_id: draft.id, input: 'Test recovery' })).result.id;
    let now = Date.now();
    for (let i = 0; i < 50 && !(await store.getState()).mcp_calls?.length; i++) await store.advance(new Date(now += 1000));
    const before = await store.getState(); const call = before.mcp_calls?.[0];
    assert.ok(call); assert.equal(call.status, 'simulated');
    assert.match(JSON.stringify(call), /example/);
    await store.close(); store = undefined; store = await createStore(directory);
    for (let i = 0; i < 20; i++) await store.advance(new Date(now += 1000));
    const after = await store.getState();
    assert.equal(after.runs.find(run => run.id === runId)?.status, 'succeeded');
    assert.equal(after.mcp_calls?.length, 1); assert.deepEqual(after.mcp_calls?.[0], call);
    const entries = after.ledger.filter(entry => entry.run_id === runId);
    assert.equal(new Set(entries.map(entry => entry.invocation_id)).size, entries.length);
    assert.ok(entries.length > 0);

    // Revocation after dispatch must remain effective even if policy is restored
    // before the invocation finishes and the workspace is restarted.
    const secondId = (await send('process.start', { process_id: draft.id, input: 'Test revocation' })).result.id;
    for (let i = 0; i < 30; i++) {
      await store.advance(new Date(now += 1000));
      if ((await store.getState()).runs.find(run => run.id === secondId)!.tasks[0].attempts.some(attempt => attempt.invocations.some(invocation => invocation.status === 'running'))) break;
    }
    const running = await store.getState();
    assert.ok(running.runs.find(run => run.id === secondId)!.tasks[0].attempts.some(attempt => attempt.invocations.some(invocation => invocation.status === 'running')));
    const scope = running.scopes[0];
    await send('policy.save', { scope_id: scope.id, constraints: { ...scope.constraints, denied_tool_ids: [toolId] } }, scope.revision);
    const restricted = (await store.getState()).scopes.find(item => item.id === scope.id)!;
    await send('policy.save', { scope_id: scope.id, constraints: scope.constraints }, restricted.revision);
    await store.close(); store = undefined; store = await createStore(directory);
    for (let i = 0; i < 20; i++) await store.advance(new Date(now += 1000));
    const revoked = await store.getState();
    assert.equal(revoked.runs.find(run => run.id === secondId)!.tasks[0].status, 'failed');
    assert.equal(revoked.mcp_calls?.filter(item => item.run_id === secondId).length ?? 0, 0);
    assert.equal(revoked.ledger.filter(entry => entry.run_id === secondId).length, 1);
  } finally {
    if (store) await store.close();
    assert.ok(resolve(directory).startsWith(root + sep));
    await rm(directory, { recursive: true, force: true });
  }
});
