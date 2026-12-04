import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, tick } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import type { LocalCommand, State } from '../src/shared.js';

const send = (state: State, type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;

test('a fresh CEO simulation inherits approved direction and assumptions, delegates, and preserves the earlier review', () => {
  const state = seedState(); const projectId = send(state, 'company.create_example', {});
  const graph = state.project_flows!.find(item => item.project_id === projectId)!;
  const [directionId, researchId, developmentId, marketingId, ceoReviewId] = graph.process_ids;
  const initial = send(state, 'project_flow.start', { flow_id: graph.id, input: 'Explore a lean SaaS company.' });
  let now = Date.now() + 1000;
  for (let i = 0; i < 250; i++) {
    tick(state, new Date(now += 1000));
    const flow = state.project_flow_runs!.find(item => item.id === initial)!;
    const direction = state.runs.find(run => run.id === flow.nodes.find(node => node.process_id === directionId)?.run_id);
    if (direction?.tasks[0].status === 'waiting_human' && !direction.tasks[0].output) send(state, 'human.submit', { run_id: direction.id, task_run_id: direction.tasks[0].id, output: 'Prioritize low-workforce SaaS.' });
    if (state.runs.find(run => run.id === flow.nodes.find(node => node.process_id === ceoReviewId)?.run_id)?.tasks[0].status === 'waiting_human') break;
  }
  const firstFlow = state.project_flow_runs!.find(item => item.id === initial)!;
  const firstReviewId = firstFlow.nodes.find(node => node.process_id === ceoReviewId)!.run_id!;
  assert.equal(state.runs.find(run => run.id === firstReviewId)!.tasks[0].status, 'waiting_human');
  state.mcp_servers = [{ id: 'fixture', name: 'Synthetic catalog', revision: 1, transport: 'stdio', command: 'never-start-this-server', args: [], server_identity: { name: 'fixture', version: '1' }, tools: [{ name: 'lookup', description: 'Fixture lookup', schema_hash: 'fixture-hash', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } }] }];
  send(state, 'skill.import', { id: 'fixture-research', version: '1.0.0', name: 'Fixture research', instructions: 'Inspect synthetic research evidence.', required_tools: ['fixture/lookup'] });
  const researchDraft = structuredClone(state.processes.find(process => process.id === researchId)!);
  researchDraft.tasks[0].team = { worker_agent_ids: [researchDraft.tasks[0].agent_id!], max_workers: 1, concurrency: 1, max_calls: 3, deadline_seconds: 600 };
  researchDraft.tasks[0].skill_refs = [{ id: 'fixture-research', version: '1.0.0' }];
  researchDraft.tasks[0].simulation_tool_calls = [{ tool_id: 'fixture/lookup', arguments: { query: 'lean SaaS opportunities' } }];
  send(state, 'process.save', { process: researchDraft }, researchDraft.revision); send(state, 'process.publish', { process_id: researchId });
  const companyId = state.scopes.find(scope => scope.id === state.projects.find(project => project.id === projectId)!.scope_id)!.parent_id!;
  const decision = send(state, 'memory.record', { scope_id: companyId, kind: 'decision', content: 'The CEO approved testing lean SaaS opportunities.', evidence: 'Fixture human decision', share_with_parent: false, share_with_descendants: true });
  const assumption = send(state, 'memory.record', { scope_id: companyId, kind: 'assumption', content: '$500/month is an unverified operating-budget assumption.', evidence: 'Fixture planning estimate', share_with_parent: false, share_with_descendants: true });
  const selected = { [researchId]: [decision, assumption], [developmentId]: [decision, assumption], [marketingId]: [decision, assumption], [ceoReviewId]: [decision, assumption] };
  const second = send(state, 'project_flow.start', { flow_id: graph.id, input: 'Evaluate the approved direction.', memory_by_process: selected });
  for (let i = 0; i < 350; i++) {
    tick(state, new Date(now += 1000));
    const flow = state.project_flow_runs!.find(item => item.id === second)!;
    const direction = state.runs.find(run => run.id === flow.nodes.find(node => node.process_id === directionId)?.run_id);
    if (direction?.tasks[0].status === 'waiting_human' && !direction.tasks[0].output) send(state, 'human.submit', { run_id: direction.id, task_run_id: direction.tasks[0].id, output: 'Apply the approved lean direction.' });
    if (state.runs.find(run => run.id === flow.nodes.find(node => node.process_id === ceoReviewId)?.run_id)?.tasks[0].status === 'waiting_human') break;
  }
  const current = state.project_flow_runs!.find(item => item.id === second)!;
  const research = state.runs.find(run => run.id === current.nodes.find(node => node.process_id === researchId)?.run_id)!;
  const review = state.runs.find(run => run.id === current.nodes.find(node => node.process_id === ceoReviewId)?.run_id)!;
  assert.equal(review.tasks[0].status, 'waiting_human');
  assert.equal(state.runs.find(run => run.id === firstReviewId)!.tasks[0].status, 'waiting_human');
  assert.equal(research.context_snapshot?.memory?.find(item => item.id === decision)?.kind, 'decision');
  assert.equal(research.context_snapshot?.memory?.find(item => item.id === assumption)?.kind, 'assumption');
  assert.equal(research.tasks[0].team_execution?.phase, 'complete');
  assert.equal(research.tasks.filter(task => task.team_worker).length, 1);
  assert.equal(research.tasks.flatMap(task => task.attempts.flatMap(attempt => attempt.invocations)).length, 3);
  const calls = (state.mcp_calls ?? []).filter(call => call.run_id === research.id);
  assert.equal(calls.length, 1); assert.equal(calls[0].status, 'simulated'); assert.equal(calls[0].tool_id, 'fixture/lookup');
  assert.match(JSON.stringify(calls[0].result), /no MCP server was contacted/);
  assert.match(review.input, /Research opportunities/); assert.match(review.input, /Estimate development/); assert.match(review.input, /Draft marketing campaign/);
});
