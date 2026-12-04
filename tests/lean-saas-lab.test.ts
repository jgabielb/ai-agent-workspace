import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createStore } from '../server/store.js';
import { applyCommand, claimCliInvocation, completeCliInvocation, tick } from '../server/engine.js';
import { populateLeanSaasLab } from '../scripts/create-lean-saas-lab.js';

test('lean SaaS lab is isolated, published, and ready for a human-led real CLI workflow', async () => {
  const store = await createStore();
  try {
    const lab = await populateLeanSaasLab(store); const state = lab.state;
    assert.equal(state.workspace.name, 'Lean SaaS Lab'); assert.equal(state.runs.length, 0);
    assert.equal(state.cli?.settings.enabled, true); assert.equal(state.cli?.settings.web_research_enabled, true);
    assert.equal(state.mcp_servers?.length ?? 0, 0);
    const processes = Object.values(lab.processes).map(id => state.processes.find(item => item.id === id)!);
    assert.equal(processes.length, 5); assert.ok(processes.every(process => process.published_version === 1 && process.execution_mode === 'cli_test'));
    assert.ok(processes.find(process => process.id === lab.processes.research)!.tasks.some(task => task.web_research));
    assert.ok(processes.find(process => process.id === lab.processes.research)!.tasks.some(task => task.team?.max_calls === 3));
    assert.ok((state.organization_memory ?? []).filter(item => item.scope_id === lab.company).every(item => item.kind === 'assumption'));
    const command = (type: 'project_flow.start' | 'human.submit' | 'project_flow.validate', payload: Record<string, unknown>) => applyCommand(state, { type, payload, idempotency_key: randomUUID() }).result;
    const flowId = command('project_flow.start', { flow_id: lab.flow, input: 'Explore lean SaaS opportunities.' }).id;
    let now = Date.now();
    for (let i = 0; i < 30 && !state.runs.some(run => run.process_id === lab.processes.direction && run.tasks[0].status === 'waiting_human'); i++) tick(state, new Date(now += 1000));
    const direction = state.runs.find(run => run.process_id === lab.processes.direction)!;
    assert.equal(direction.tasks[0].status, 'waiting_human');
    command('human.submit', { run_id: direction.id, task_run_id: direction.tasks[0].id, output: 'Test small B2B SaaS opportunities.' });
    for (let i = 0; i < 40 && !state.project_flow_runs!.find(flow => flow.id === flowId)!.nodes[0].validation; i++) tick(state, new Date(now += 1000));
    const flow = state.project_flow_runs!.find(item => item.id === flowId)!;
    assert.equal(flow.nodes[0].validation?.status, 'pending');
    assert.equal(flow.nodes[0].validation?.framework_stages?.[0].activity_task_id, lab.activity.direction);
    assert.equal(state.runs.some(run => run.process_id === lab.processes.research), false);
  } finally { await store.close(); }
});

test('lab workflow reaches a CEO decision with fixture CLI results and human reviews', async () => {
  const store = await createStore();
  try {
    const lab = await populateLeanSaasLab(store); const state = lab.state;
    for (const status of state.cli!.runner_statuses) { status.detected = true; status.authenticated = true; status.web_research_supported = true; }
    const send = (type: 'project_flow.start' | 'human.submit' | 'project_flow.validate', payload: Record<string, unknown>) => applyCommand(state, { type, payload, idempotency_key: randomUUID() }).result;
    const id = send('project_flow.start', { flow_id: lab.flow, input: 'Explore low-overhead B2B SaaS.' }).id;
    let now = Date.now(); let calls = 0; let submittedDecision = false;
    for (let i = 0; i < 500 && state.project_flow_runs!.find(flow => flow.id === id)!.status !== 'succeeded'; i++) {
      tick(state, new Date(now += 1000));
      const flow = state.project_flow_runs!.find(item => item.id === id)!;
      const human = flow.nodes.flatMap(node => state.runs.filter(run => run.id === node.run_id)).flatMap(run => run.tasks.filter(task => task.kind === 'human' && task.status === 'waiting_human' && !task.output).map(task => ({ run, task })))[0];
      if (human) { if (human.run.process_id === lab.processes.decision) submittedDecision = true; send('human.submit', { run_id: human.run.id, task_run_id: human.task.id, output: human.run.process_id === lab.processes.direction ? 'Focus on small teams; $500/month is an assumption.' : 'Test idea A; defer idea B.' }); continue; }
      const review = flow.nodes.find(node => node.status === 'awaiting_validation' && node.validation?.status === 'pending');
      if (review) { send('project_flow.validate', { flow_run_id: id, process_id: review.process_id, target_hash: review.validation!.target_hash, decision: 'accept', reason: 'Fixture review.' }); continue; }
      const request = claimCliInvocation(state, 'fixture', ['claude_cli', 'codex_cli'], new Date(now));
      if (!request) continue;
      calls++;
      const task = state.runs.find(run => run.id === request.run_id)!.tasks.find(item => item.id === request.task_run_id)!;
      const output = task.spec.team && !task.team_execution ? JSON.stringify({ action: 'delegate', workers: [{ agent_id: task.spec.team.worker_agent_ids[0], question: 'Identify the largest assumption.', input_ids: ['task-input'], required: true }] }) : request.web_research ? 'Synthetic fixture evidence [Source](https://example.com/research).' : 'Fixture deliverable: idea A and idea B; limitations remain.';
      completeCliInvocation(state, { id: randomUUID(), invocation_id: request.invocation_id, run_id: request.run_id, task_run_id: request.task_run_id, runner_kind: request.runner_kind, dispatch_token: request.dispatch_token, status: 'succeeded', output, requested_model: request.requested_model, reported_model: null, input_tokens: 100, output_tokens: 30, cached_input_tokens: 0, cache_write_tokens: null, reasoning_tokens: null, cost_estimate_usd: null, cost_basis: 'unavailable', session_id: null, recorded_at: new Date().toISOString(), duration_ms: 1, error: null, exit_code: 0, evidence_hash: 'e'.repeat(64), process_closed: true, ...(request.web_research ? { web_research_requested: true, web_evidence_status: 'observed' as const, web_activity: [{ id: 'web-fixture', tool: 'web_search' as const, status: 'succeeded' as const, query: 'test', url: null, source_urls: ['https://example.com/research'], error: null }], sources: [{ url: 'https://example.com/research', title: 'Fixture', provenance: 'tool_result' as const }] } : {}) }, new Date(now));
    }
    const flow = state.project_flow_runs!.find(item => item.id === id)!;
    assert.equal(flow.status, 'succeeded', JSON.stringify({ status: flow.status, blocker: flow.blocker, nodes: flow.nodes }));
    assert.equal(submittedDecision, true); assert.ok(calls >= 8);
    const research = state.runs.find(run => run.id === flow.nodes.find(node => node.process_id === lab.processes.research)?.run_id)!;
    assert.equal(research.tasks.find(task => task.spec.team)?.team_execution?.phase, 'complete');
  } finally { await store.close(); }
});
