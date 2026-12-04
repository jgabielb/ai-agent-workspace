import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, resolvePolicy, tick } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import type { LocalCommand, State } from '../src/shared.js';

function send(state: State, type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) {
  return applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;
}
test('project handoff captures an authorized team revision alongside the result', () => {
  const state = seedState(); const projectId = send(state, 'company.create_example', {});
  const flow = state.project_flows!.find(item => item.project_id === projectId)!;
  const [directionId, researchId, developmentId] = flow.process_ids;
  const draft = structuredClone(state.processes.find(process => process.id === researchId)!);
  draft.tasks[0].constraints.require_approval = true;
  draft.tasks[0].team = { worker_agent_ids: [draft.tasks[0].agent_id!], max_workers: 1, concurrency: 1, max_calls: 3, deadline_seconds: 600 };
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: researchId });
  send(state, 'project_flow.save', { flow: { ...flow, acceptance_type: 'agent', acceptance_agent_id: state.agents[1].id, acceptance_rubric: 'Review the evidence and limitations.' } }, flow.revision);
  const flowRunId = send(state, 'project_flow.start', { flow_id: flow.id, input: 'Explore the direction.' });
  let now = Date.now() + 1000; let rejected = false; let revised = false; let reviewVerified = false;
  for (let i = 0; i < 250; i++) {
    tick(state, new Date(now += 1000));
    const flowRun = state.project_flow_runs!.find(item => item.id === flowRunId)!;
    const direction = state.runs.find(run => run.id === flowRun.nodes.find(node => node.process_id === directionId)?.run_id);
    if (direction?.tasks[0].status === 'waiting_human' && !direction.tasks[0].output) send(state, 'human.submit', { run_id: direction.id, task_run_id: direction.tasks[0].id, output: 'Prioritize lean products.' });
    const research = state.runs.find(run => run.id === flowRun.nodes.find(node => node.process_id === researchId)?.run_id);
    const approval = research?.approvals.find(item => item.status === 'pending');
    if (approval && research) {
      const worker = research.tasks.find(task => task.id === approval.task_run_id)?.team_worker;
      send(state, 'approval.decide', { approval_id: approval.id, decision: worker && !rejected ? 'reject' : 'approve', target_hash: approval.target_hash });
      if (worker) rejected = true;
    }
    const latestResearch = state.runs.find(run => run.id === research?.id);
    if (latestResearch?.tasks[0].team_execution?.phase === 'blocked' && !revised) {
      send(state, 'team.revise_plan', { run_id: latestResearch.id, task_run_id: latestResearch.tasks[0].id, worker_ids: [], reason: 'Proceed with the missing worker explicitly disclosed.' }); revised = true;
    }
    const researchNode = state.project_flow_runs!.find(item => item.id === flowRunId)!.nodes.find(node => node.process_id === researchId)!;
    if (researchNode.validation?.reviewer_run_id && latestResearch && !reviewVerified) {
      const reviewer = state.runs.find(run => run.id === researchNode.validation!.reviewer_run_id)!;
      assert.match(reviewer.input, /missing worker explicitly disclosed/);
      const stale = structuredClone(state);
      stale.runs.find(run => run.id === latestResearch.id)!.tasks.find(task => task.team_worker)!.status = 'succeeded';
      tick(stale, new Date(now + 1000));
      assert.ok(stale.runs.find(run => run.id === reviewer.id)!.stop_intent);
      reviewVerified = true;
    }
    if (state.runs.some(run => run.id === state.project_flow_runs!.find(item => item.id === flowRunId)!.nodes.find(node => node.process_id === developmentId)?.run_id)) break;
  }
  const result = state.project_flow_runs!.find(item => item.id === flowRunId)!;
  const development = state.runs.find(run => run.id === result.nodes.find(node => node.process_id === developmentId)?.run_id)!;
  assert.equal(rejected, true); assert.equal(revised, true); assert.equal(reviewVerified, true); assert.ok(development);
  assert.match(development.input, /Recorded team evidence/); assert.match(development.input, /missing worker explicitly disclosed/);
  assert.match(development.context_snapshot?.upstream_evidence?.[0].output ?? '', /missing worker explicitly disclosed/);
});
test('project agent review runs separately and gates the handoff on its bound verdict', () => {
  const state = seedState(); const draft = structuredClone(state.processes[0]);
  draft.tasks = draft.tasks.slice(0, 1); draft.edges = [];
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const flowId = send(state, 'project_flow.save', { flow: { project_id: draft.project_id, name: 'Agent review', process_ids: [draft.id], edges: [], acceptance_type: 'agent', acceptance_agent_id: state.agents[1].id, acceptance_rubric: 'Check evidence.' } });
  const flowRunId = send(state, 'project_flow.start', { flow_id: flowId, input: 'Assess a project.' });
  let now = Date.now() + 1000;
  for (let i = 0; i < 100 && !state.project_flow_runs!.find(item => item.id === flowRunId)!.nodes[0].validation?.reviewer_run_id; i++) tick(state, new Date(now += 1000));
  let flow = state.project_flow_runs!.find(item => item.id === flowRunId)!; const node = flow.nodes[0];
  assert.equal(node.status, 'awaiting_validation'); assert.equal(node.validation?.status, 'pending');
  const reviewerId = node.validation!.reviewer_run_id!; const originalId = node.run_id!;
  assert.notEqual(reviewerId, originalId); assert.equal(state.runs.find(run => run.id === reviewerId)?.flow_review?.target_hash, node.validation?.target_hash);
  const stale = structuredClone(state);
  stale.runs.find(run => run.id === originalId)!.tasks[0].output = 'Changed evidence';
  tick(stale, new Date(now + 1000));
  const oldReview = stale.runs.find(run => run.id === reviewerId)!;
  assert.ok(oldReview.stop_intent || oldReview.status === 'cancelled');
  assert.notEqual(stale.project_flow_runs!.find(item => item.id === flowRunId)!.nodes[0].validation?.reviewer_run_id, reviewerId);
  const malformed = structuredClone(state);
  const malformedReview = malformed.runs.find(run => run.id === reviewerId)!;
  malformedReview.status = 'succeeded'; malformedReview.tasks[0].status = 'succeeded'; malformedReview.tasks[0].output = '{}';
  tick(malformed, new Date(now + 1000));
  assert.equal(malformed.project_flow_runs!.find(item => item.id === flowRunId)!.nodes[0].validation?.status, 'insufficient_evidence');
  for (let i = 0; i < 100 && state.project_flow_runs!.find(item => item.id === flowRunId)!.status !== 'succeeded'; i++) tick(state, new Date(now += 1000));
  flow = state.project_flow_runs!.find(item => item.id === flowRunId)!;
  assert.equal(flow.status, 'succeeded'); assert.equal(flow.nodes[0].validation?.status, 'accepted');
  assert.match(flow.nodes[0].validation!.reason, /Synthetic validator/);
  assert.ok(state.ledger.some(entry => entry.run_id === reviewerId));
  assert.equal(state.runs.filter(run => run.flow_review?.flow_run_id === flowRunId).length, 1);
});
test('owning unit agent reviews project closure with pinned results and metrics', () => {
  const state = seedState(); const scope = state.scopes.find(item => item.id === 'scope-research')!;
  send(state, 'scope.closure_rule', { scope_id: scope.id, type: 'agent', agent_id: state.agents[1].id, rubric: 'Review delivery and metric coverage.' }, scope.revision);
  const projectId = send(state, 'project.create', { parent_id: scope.id, name: 'Closure test' });
  const processId = send(state, 'process.create', { project_id: projectId, owner_scope_id: scope.id, name: 'Deliver' });
  const draft = structuredClone(state.processes.find(item => item.id === processId)!); const task = structuredClone(state.processes[0].tasks[0]); task.id = randomUUID();
  draft.tasks = [task]; draft.edges = []; send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: processId });
  const flowId = send(state, 'project_flow.save', { flow: { project_id: projectId, name: 'Closure flow', process_ids: [processId], edges: [] } });
  const flowRunId = send(state, 'project_flow.start', { flow_id: flowId, input: 'Deliver a result.' }); let now = Date.now() + 1000;
  for (let i = 0; i < 120 && !state.project_flow_runs!.find(item => item.id === flowRunId)!.closure_validation?.reviewer_run_id; i++) tick(state, new Date(now += 1000));
  let flow = state.project_flow_runs!.find(item => item.id === flowRunId)!; const reviewId = flow.closure_validation!.reviewer_run_id!;
  assert.equal(flow.closure_validation?.status, 'pending'); assert.ok(flow.closure_validation?.metrics?.length);
  assert.equal(state.runs.find(run => run.id === reviewId)?.flow_review?.kind, 'closure');
  const stale = structuredClone(state); stale.runs.find(run => run.id === flow.nodes[0].run_id)!.tasks[0].output = 'Changed'; tick(stale, new Date(now + 1000));
  assert.ok(stale.runs.find(run => run.id === reviewId)!.stop_intent);
  const revised = structuredClone(state); const oldProcessRun = flow.nodes[0].run_id!;
  const revisedReview = revised.runs.find(run => run.id === reviewId)!;
  revisedReview.status = 'succeeded'; revisedReview.tasks[0].status = 'succeeded'; revisedReview.tasks[0].output = JSON.stringify({ verdict: 'request_changes', reason: 'Improve the deliverable.' });
  tick(revised, new Date(now + 1000));
  const closure = revised.project_flow_runs!.find(item => item.id === flowRunId)!.closure_validation!;
  assert.equal(closure.status, 'changes_requested');
  assert.throws(() => send(revised, 'project_flow.rework_closure', { flow_run_id: flowRunId, process_id: processId, target_hash: 'stale', reason: 'Improve.' }), /changed/i);
  send(revised, 'project_flow.rework_closure', { flow_run_id: flowRunId, process_id: processId, target_hash: closure.target_hash, reason: 'Improve the deliverable.' });
  const restarted = revised.project_flow_runs!.find(item => item.id === flowRunId)!;
  assert.equal(restarted.nodes[0].status, 'pending'); assert.equal(restarted.previous_closure_reviews?.length, 1);
  for (let i = 0; i < 100 && revised.project_flow_runs!.find(item => item.id === flowRunId)!.status !== 'succeeded'; i++) tick(revised, new Date(now += 1000));
  assert.notEqual(revised.project_flow_runs!.find(item => item.id === flowRunId)!.nodes[0].run_id, oldProcessRun);
  assert.equal(revised.project_flow_runs!.find(item => item.id === flowRunId)!.status, 'succeeded');
  for (let i = 0; i < 100 && state.project_flow_runs!.find(item => item.id === flowRunId)!.status !== 'succeeded'; i++) tick(state, new Date(now += 1000));
  flow = state.project_flow_runs!.find(item => item.id === flowRunId)!;
  assert.equal(flow.status, 'succeeded'); assert.equal(flow.closure_validation?.status, 'accepted');
  assert.match(flow.closure_validation!.reason, /Synthetic validator/); assert.ok(state.ledger.some(entry => entry.run_id === reviewId));
});
test('project flow waits for CEO input and hands outputs to a separately owned process', () => {
  const state = seedState();
  const unit = send(state, 'scope.create', { parent_id: 'scope-workspace', name: 'Development' });
  const project = send(state, 'project.create', { parent_id: 'scope-workspace', name: 'Company project' });
  const makeProcess = (name: string, human: boolean) => {
    const processId = send(state, 'process.create', { project_id: project, name, owner_scope_id: unit });
    const process = structuredClone(state.processes.find(item => item.id === processId)!);
    const task = structuredClone(state.processes[0].tasks[0]);
    task.id = randomUUID(); task.name = name; task.kind = human ? 'human' : 'agent';
    if (human) { task.agent_id = null; task.model_id = null; }
    process.tasks = [task]; process.edges = [];
    send(state, 'process.save', { process }, process.revision);
    send(state, 'process.publish', { process_id: processId });
    return processId;
  };
  const ceo = makeProcess('CEO direction', true), development = makeProcess('Development', false);
  state.scopes.find(scope => scope.id === unit)!.constraints.denied_actions.push('unit.test');
  const dev = state.processes.find(process => process.id === development)!;
  assert.ok(resolvePolicy(state, dev, dev.tasks[0]).denied_actions.includes('unit.test'));
  const flow = send(state, 'project_flow.save', { flow: { project_id: project, name: 'Company', process_ids: [ceo, development], edges: [{ id: 'handoff', source: ceo, target: development }] } });
  assert.throws(() => send(state, 'project_flow.save', { flow: { project_id: project, name: 'Cycle', process_ids: [ceo, development], edges: [{ id: 'a', source: ceo, target: development }, { id: 'b', source: development, target: ceo }] } }));
  const memoryId = send(state, 'memory.record', { scope_id: unit, kind: 'assumption', content: '$500 is provisional', evidence: 'CEO discussion', share_with_parent: false });
  const flowId = send(state, 'project_flow.start', { flow_id: flow, input: 'Build a low-budget SaaS company.', memory_by_process: { [development]: [memoryId] } });
  let now = Date.now() + 3600000;
  const step = () => tick(state, new Date(now += 1000));
  for (let i = 0; i < 30 && !state.runs.some(run => run.status === 'waiting_human'); i++) step();
  assert.ok(state.runs.length, JSON.stringify(state.project_flow_runs));
  const ceoRun = state.runs.find(run => run.process_id === ceo)!;
  assert.equal(ceoRun.status, 'waiting_human');
  assert.equal(state.runs.filter(run => run.process_id === development).length, 0);
  send(state, 'memory.revise', { id: memoryId, content: '$800 is provisional', evidence: 'Revised discussion', share_with_parent: false, status: 'active' }, 1);
  send(state, 'human.submit', { run_id: ceoRun.id, task_run_id: ceoRun.tasks[0].id, output: 'Prioritize low operating costs.' });
  for (let i = 0; i < 100 && state.project_flow_runs?.find(run => run.id === flowId)?.status !== 'succeeded'; i++) step();
  assert.equal(state.project_flow_runs?.find(run => run.id === flowId)?.status, 'succeeded');
  const developmentRun = state.runs.find(run => run.process_id === development)!;
  assert.match(developmentRun.input, /Prioritize low operating costs/);
  assert.match(developmentRun.input, /Build a low-budget SaaS company/);
  assert.equal(developmentRun.context_snapshot?.memory?.[0].content, '$500 is provisional');
  assert.equal(developmentRun.context_snapshot?.memory?.[0].version, 1);
  assert.equal(state.runs.filter(run => run.process_id === development).length, 1);
});

test('CEO example creates separate units and a complete simulated workflow', () => {
  const state = seedState();
  const project = send(state, 'company.create_example', {});
  const flow = state.project_flows!.find(item => item.project_id === project)!;
  assert.equal(flow.process_ids.length, 5);
  assert.deepEqual(state.scopes.filter(scope => ['Research', 'Development', 'Marketing'].includes(scope.name)).map(scope => scope.name), ['Research', 'Development', 'Marketing']);
  const id = send(state, 'project_flow.start', { flow_id: flow.id, input: 'Build a lean SaaS business.' });
  let time = Date.now() + 3600000;
  for (let i = 0; i < 250; i++) {
    tick(state, new Date(time += 1000));
    for (const run of [...state.runs]) for (const task of run.tasks) if (task.kind === 'human' && task.status === 'waiting_human') send(state, 'human.submit', { run_id: run.id, task_run_id: task.id, output: 'CEO decision: proceed with a lean SaaS.' });
    if (state.project_flow_runs!.find(item => item.id === id)?.status === 'succeeded') break;
  }
  const result = state.project_flow_runs!.find(item => item.id === id)!;
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(result.nodes.filter(node => node.run_id).length, 5);
  const review = state.runs.find(run => run.process_id === flow.process_ids[4])!;
  assert.match(review.input, /Output from Research opportunities/);
  assert.match(review.input, /Output from Estimate development/);
  assert.match(review.input, /Output from Draft marketing campaign/);
});

test('retracted memory blocks a pending workflow process before it starts', () => {
  const state = seedState();
  const project = send(state, 'company.create_example', {});
  const flow = state.project_flows!.find(item => item.project_id === project)!;
  const research = state.processes.find(item => item.id === flow.process_ids[1])!;
  const memory = send(state, 'memory.record', { scope_id: research.owner_scope_id, kind: 'finding', content: 'Finding', evidence: 'Source', share_with_parent: false });
  const flowId = send(state, 'project_flow.start', { flow_id: flow.id, input: 'Explore', memory_by_process: { [research.id]: [memory] } });
  let now = Date.now() + 3600000;
  for (let i = 0; i < 20 && !state.runs.some(run => run.status === 'waiting_human'); i++) tick(state, new Date(now += 1000));
  const ceo = state.runs.find(run => run.process_id === flow.process_ids[0])!;
  send(state, 'memory.revise', { id: memory, status: 'retracted', content: 'Finding', evidence: 'Source', share_with_parent: false }, 1);
  send(state, 'human.submit', { run_id: ceo.id, task_run_id: ceo.tasks[0].id, output: 'Proceed' });
  for (let i = 0; i < 40 && state.project_flow_runs!.find(item => item.id === flowId)!.status !== 'blocked'; i++) tick(state, new Date(now += 1000));
  const result = state.project_flow_runs!.find(item => item.id === flowId)!;
  assert.equal(result.status, 'blocked');
  assert.match(result.blocker!, /memory/i);
  assert.equal(state.runs.some(run => run.process_id === research.id), false);
});

test('project flow requires a decision on the exact process result before handoff', () => {
  const state = seedState();
  const project = send(state, 'company.create_example', {});
  const existing = state.project_flows!.find(item => item.project_id === project)!;
  const flowId = send(state, 'project_flow.save', { flow: { ...existing, acceptance_type: 'human' } }, existing.revision);
  const runId = send(state, 'project_flow.start', { flow_id: flowId, input: 'Explore' });
  let now = Date.now() + 3600000;
  for (let i = 0; i < 30 && !state.runs.some(run => run.status === 'waiting_human'); i++) tick(state, new Date(now += 1000));
  const ceo = state.runs.find(run => run.process_id === existing.process_ids[0])!;
  send(state, 'human.submit', { run_id: ceo.id, task_run_id: ceo.tasks[0].id, output: 'Proceed' });
  for (let i = 0; i < 40 && !state.project_flow_runs!.find(item => item.id === runId)!.nodes[0].validation; i++) tick(state, new Date(now += 1000));
  const node = state.project_flow_runs!.find(item => item.id === runId)!.nodes[0];
  assert.equal(node.status, 'awaiting_validation');
  assert.equal(state.runs.some(run => run.process_id === existing.process_ids[1]), false);
  assert.throws(() => send(state, 'project_flow.validate', { flow_run_id: runId, process_id: node.process_id, target_hash: 'stale', decision: 'accept', reason: 'Reviewed' }));
  send(state, 'project_flow.validate', { flow_run_id: runId, process_id: node.process_id, target_hash: node.validation!.target_hash, decision: 'insufficient_evidence', reason: 'Need support' });
  tick(state, new Date(now += 1000));
  assert.equal(state.project_flow_runs!.find(item => item.id === runId)!.nodes[0].validation?.status, 'insufficient_evidence');
  assert.equal(state.runs.some(run => run.process_id === existing.process_ids[1]), false);
  send(state, 'project_flow.validate', { flow_run_id: runId, process_id: node.process_id, target_hash: node.validation!.target_hash, decision: 'accept', reason: 'Reviewed' });
  tick(state, new Date(now += 1000));
  assert.deepEqual(state.project_flow_runs!.find(item => item.id === runId)!.nodes[0].validation?.decisions?.map(item => item.decision), ['insufficient_evidence', 'accept']);
  assert.ok(state.runs.some(run => run.process_id === existing.process_ids[1]));
});

test('project rework starts a new process run with feedback and retains the original review', () => {
  const state = seedState();
  const project = send(state, 'company.create_example', {});
  const existing = state.project_flows!.find(item => item.project_id === project)!;
  const flowId = send(state, 'project_flow.save', { flow: { ...existing, acceptance_type: 'human' } }, existing.revision);
  const flowRunId = send(state, 'project_flow.start', { flow_id: flowId, input: 'Explore' });
  let now = Date.now() + 3600000;
  for (let i = 0; i < 30 && !state.runs.some(run => run.status === 'waiting_human'); i++) tick(state, new Date(now += 1000));
  const first = state.runs.find(run => run.process_id === existing.process_ids[0])!;
  send(state, 'human.submit', { run_id: first.id, task_run_id: first.tasks[0].id, output: 'Initial direction' });
  for (let i = 0; i < 40 && !state.project_flow_runs!.find(item => item.id === flowRunId)!.nodes[0].validation; i++) tick(state, new Date(now += 1000));
  const node = state.project_flow_runs!.find(item => item.id === flowRunId)!.nodes[0];
  send(state, 'project_flow.validate', { flow_run_id: flowRunId, process_id: node.process_id, target_hash: node.validation!.target_hash, decision: 'request_changes', reason: 'Clarify the budget' });
  for (let i = 0; i < 20 && state.runs.filter(run => run.process_id === node.process_id).length < 2; i++) tick(state, new Date(now += 1000));
  const flow = state.project_flow_runs!.find(item => item.id === flowRunId)!;
  const updated = flow.nodes[0];
  const second = state.runs.find(run => run.id === updated.run_id)!;
  assert.notEqual(second.id, first.id);
  assert.match(second.input, /Initial direction/);
  assert.match(second.input, /Clarify the budget/);
  assert.equal(updated.previous_reviews?.[0].run_id, first.id);
  assert.equal(updated.previous_reviews?.[0].validation.status, 'changes_requested');
  assert.equal(state.runs.some(run => run.process_id === existing.process_ids[1]), false);
});

test('owning unit reviews project closure against accepted process evidence', () => {
  const state = seedState();
  const projectId = send(state, 'company.create_example', {});
  const project = state.projects.find(item => item.id === projectId)!;
  const scope = state.scopes.find(item => item.id === project.scope_id)!;
  const owner = state.scopes.find(item => item.id === scope.parent_id)!;
  send(state, 'scope.closure_rule', { scope_id: owner.id, type: 'human' }, owner.revision);
  const flow = state.project_flows!.find(item => item.project_id === projectId)!;
  const id = send(state, 'project_flow.start', { flow_id: flow.id, input: 'Explore' });
  let time = Date.now() + 3600000;
  for (let i = 0; i < 250; i++) {
    tick(state, new Date(time += 1000));
    for (const run of [...state.runs]) for (const task of run.tasks) if (task.kind === 'human' && task.status === 'waiting_human') send(state, 'human.submit', { run_id: run.id, task_run_id: task.id, output: 'CEO decision' });
    if (state.project_flow_runs!.find(item => item.id === id)?.closure_validation?.status === 'pending') break;
  }
  const pending = state.project_flow_runs!.find(item => item.id === id)!;
  assert.equal(pending.status, 'waiting_human');
  assert.ok(pending.nodes.every(node => node.status === 'succeeded'));
  assert.throws(() => send(state, 'project_flow.validate_closure', { flow_run_id: id, target_hash: 'stale', decision: 'accept', reason: 'Reviewed' }));
  send(state, 'project_flow.validate_closure', { flow_run_id: id, target_hash: pending.closure_validation!.target_hash, decision: 'insufficient_evidence', reason: 'Need cost coverage' });
  tick(state, new Date(time += 1000));
  assert.equal(state.project_flow_runs!.find(item => item.id === id)?.status, 'waiting_human');
  send(state, 'project_flow.validate_closure', { flow_run_id: id, target_hash: pending.closure_validation!.target_hash, decision: 'accept', reason: 'Reviewed all results' });
  assert.equal(state.project_flow_runs!.find(item => item.id === id)?.status, 'succeeded');
});
