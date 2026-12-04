import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import test from 'node:test';
import { createStore } from '../server/store.js';
import { discoverMcp } from '../server/mcp-discovery.js';
import type { LocalCommand } from '../src/shared.js';

test('transactional CEO simulations use a discovered fixture and preserve the prior review', async () => {
  const store = await createStore();
  try {
    const send = (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => store.execute({ type, payload, expected_revision, idempotency_key: randomUUID() });
    const projectId = (await send('company.create_example', {})).result.id;
    let state = await store.getState(); const graph = state.project_flows!.find(flow => flow.project_id === projectId)!;
    const [directionId, researchId, developmentId, marketingId, reviewId] = graph.process_ids;
    let now = Date.now();
    const advanceToReview = async (flowId: string) => {
      for (let i = 0; i < 250; i++) {
        await store.advance(new Date(now += 1000)); state = await store.getState();
        const flow = state.project_flow_runs!.find(item => item.id === flowId)!;
        const direction = state.runs.find(run => run.id === flow.nodes.find(node => node.process_id === directionId)?.run_id);
        if (direction?.tasks[0].status === 'waiting_human' && !direction.tasks[0].output) await send('human.submit', { run_id: direction.id, task_run_id: direction.tasks[0].id, output: 'Test direction: prioritize lean SaaS.' });
        const review = state.runs.find(run => run.id === flow.nodes.find(node => node.process_id === reviewId)?.run_id);
        if (review?.tasks[0].status === 'waiting_human') return review.id;
      }
      throw new Error('CEO review did not become ready.');
    };
    const firstId = (await send('project_flow.start', { flow_id: graph.id, input: 'First test run.' })).result.id;
    const firstReviewId = await advanceToReview(firstId);
    const created = await send('mcp.server.save', { name: 'Fixture', transport: 'stdio', command: process.execPath, args: [resolve('tests/fixtures/mcp-discovery-server.mjs')] });
    const server = created.state.mcp_servers!.find(item => item.id === created.result.id)!;
    const discovered = await discoverMcp(server); await store.recordMcpDiscovery(server.id, server.revision, discovered);
    const toolId = server.id + '/lookup';
    await send('skill.import', { id: 'fixture-research', version: '1.0.0', name: 'Fixture research', instructions: 'Inspect synthetic research.', required_tools: [toolId] });
    state = await store.getState(); const draft = structuredClone(state.processes.find(process => process.id === researchId)!);
    draft.tasks[0].team = { worker_agent_ids: [draft.tasks[0].agent_id!], max_workers: 1, concurrency: 1, max_calls: 3, deadline_seconds: 600 };
    draft.tasks[0].skill_refs = [{ id: 'fixture-research', version: '1.0.0' }];
    draft.tasks[0].simulation_tool_calls = [{ tool_id: toolId, arguments: { query: 'lean SaaS opportunities' } }];
    await send('process.save', { process: draft }, draft.revision); await send('process.publish', { process_id: researchId });
    state = await store.getState(); const companyId = state.scopes.find(scope => scope.id === state.projects.find(project => project.id === projectId)!.scope_id)!.parent_id!;
    const decision = (await send('memory.record', { scope_id: companyId, kind: 'decision', content: 'Fixture CEO decision: test lean SaaS.', evidence: 'Synthetic test decision', share_with_parent: false, share_with_descendants: true })).result.id;
    const assumption = (await send('memory.record', { scope_id: companyId, kind: 'assumption', content: '$500/month is an unverified assumption.', evidence: 'Synthetic test estimate', share_with_parent: false, share_with_descendants: true })).result.id;
    const memory = Object.fromEntries([researchId, developmentId, marketingId, reviewId].map(id => [id, [decision, assumption]]));
    const secondId = (await send('project_flow.start', { flow_id: graph.id, input: 'Second test run.', memory_by_process: memory })).result.id;
    const secondReviewId = await advanceToReview(secondId);
    state = await store.getState(); const second = state.project_flow_runs!.find(flow => flow.id === secondId)!;
    const research = state.runs.find(run => run.id === second.nodes.find(node => node.process_id === researchId)!.run_id)!;
    assert.equal(state.runs.find(run => run.id === firstReviewId)?.tasks[0].status, 'waiting_human');
    assert.equal(state.runs.find(run => run.id === secondReviewId)?.tasks[0].status, 'waiting_human');
    assert.equal(research.context_snapshot?.memory?.find(item => item.id === decision)?.kind, 'decision');
    assert.equal(research.context_snapshot?.memory?.find(item => item.id === assumption)?.kind, 'assumption');
    assert.equal(research.tasks[0].team_execution?.phase, 'complete');
    assert.equal(research.tasks.filter(task => task.team_worker).length, 1);
    assert.equal(research.tasks.flatMap(task => task.attempts.flatMap(attempt => attempt.invocations)).filter(invocation => invocation.status !== 'cancelled' || invocation.started_at).length, 3);
    const calls = state.mcp_calls!.filter(call => call.run_id === research.id);
    assert.equal(calls.length, 1); assert.equal(calls[0].status, 'simulated'); assert.equal(calls[0].tool_id, toolId);
    assert.match(JSON.stringify(calls[0].result), /no MCP server was contacted/);
  } finally { await store.close(); }
});
