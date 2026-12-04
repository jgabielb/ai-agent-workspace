import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, claimCliInvocation, completeCliInvocation, flowEvidenceText, recoverCliInvocations, resolvePolicy, tick } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import { captureMetricsForRuns } from '../server/unit-metrics.js';
import type { CliResultRecord, CliRunnerRequest, LocalCommand, ProcessRun, State } from '../src/shared.js';

const clocks = new WeakMap<State, number>();
function command(state: State, type: LocalCommand['type'], payload: Record<string, unknown>) {
  return applyCommand(state, { type, payload, idempotency_key: randomUUID(),
    expected_revision: type === 'policy.save' ? state.scopes.find(scope => scope.id === payload.scope_id)?.revision : undefined });
}
function step(state: State): void {
  const next = (clocks.get(state) ?? Date.now() + 3600000) + 1000;
  clocks.set(state, next); tick(state, new Date(next));
}
function until(state: State, predicate: () => boolean): void {
  for (let i = 0; i < 100 && !predicate(); i++) step(state);
  assert.ok(predicate(), 'The bounded fixture reached its expected lifecycle state.');
}
function fixture(maxCalls = 4): { state: State; runId: string } {
  const state = seedState();
  command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true, max_calls_per_run: maxCalls });
  const created = command(state, 'cli.create_example', {});
  const response = command(state, 'process.start', { process_id: created.result.id, execution_mode: 'cli_test', input: 'Explain a small personal agent workspace in one paragraph.' });
  const runId = response.result.run_id!;
  until(state, () => current(state, runId).tasks.some(task => task.attempts.some(attempt => attempt.invocations.some(invocation => invocation.status === 'prepared'))));
  return { state, runId };
}
function current(state: State, id: string): ProcessRun { return state.runs.find(run => run.id === id)!; }
function result(request: CliRunnerRequest, cost: string | null = null): CliResultRecord {
  return { id: randomUUID(), invocation_id: request.invocation_id, run_id: request.run_id, task_run_id: request.task_run_id,
    runner_kind: request.runner_kind, dispatch_token: request.dispatch_token, status: 'succeeded', output: 'Actual adapter fixture text for ' + request.runner_kind + '.',
    requested_model: request.requested_model, reported_model: cost === null ? null : 'fixture-reported-model',
    input_tokens: 120, output_tokens: 30, cached_input_tokens: 20, cache_write_tokens: null, reasoning_tokens: null,
    cost_estimate_usd: cost, cost_basis: cost === null ? 'unavailable' : 'cli_reported_estimate', session_id: null,
    recorded_at: new Date().toISOString(), duration_ms: 25, error: null, exit_code: 0, evidence_hash: 'e'.repeat(64) };
}

test('CLI compatibility profiles require an explicit owner action and never change simulation rules', () => {
  const state = seedState(), original = structuredClone(state.scopes.map(scope => scope.constraints));
  command(state, 'cli.configure', { enabled: true });
  assert.ok(state.scopes.every(scope => scope.cli_constraints === undefined));
  assert.throws(() => command(state, 'cli.create_example', {}), /hard monetary budget|hard output-token cap/);
  command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true });
  assert.deepEqual(state.scopes.map(scope => scope.constraints), original);
  assert.ok(state.scopes.every(scope => scope.cli_constraints?.budget_usd === null && scope.cli_constraints.max_output_tokens === null && scope.cli_constraints.max_dynamic_tasks === 0));
  const created = command(state, 'cli.create_example', {});
  const process = state.processes.find(item => item.id === created.result.id)!;
  const policy = resolvePolicy(state, process, process.tasks[0]);
  assert.deepEqual(policy.allowed_model_ids, ['cli-claude', 'cli-codex']);
  assert.equal(policy.enforcement?.budget, 'not_configured');
  assert.equal(policy.enforcement?.output_tokens, 'not_configured');
  assert.throws(() => command(state, 'process.start', { process_id: process.id, execution_mode: 'simulated' }), /match its immutable published version/);
});

test('tick cannot turn a prepared or dispatched CLI request into simulated output or usage', () => {
  const { state, runId } = fixture();
  for (let i = 0; i < 20; i++) step(state);
  assert.equal(state.cli_results!.length, 0);
  assert.equal(current(state, runId).tasks[0].output, null);
  assert.equal(claimCliInvocation(state, 'worker', []), null, 'an unready adapter cannot cross the dispatch latch');
  const request = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli']);
  assert.ok(request);
  assert.equal(claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli']), null);
  for (let i = 0; i < 20; i++) step(state);
  const task = current(state, runId).tasks[0];
  assert.equal(task.attempts[0].invocations[0].status, 'dispatching');
  assert.equal(task.output, null);
  assert.equal(state.ledger.length, 0);
  assert.equal(current(state, runId).cost_status, 'unavailable');
  assert.equal(current(state, runId).unknown_cost_invocations, 1);
});

test('CLI agent validator uses its own accounted call and only releases a current accepted candidate', () => {
  const state = seedState();
  command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true, max_calls_per_run: 4 });
  const processId = command(state, 'cli.create_example', {}).result.id;
  const validator = { ...structuredClone(state.agents[1]), id: 'cli-validator', model_id: 'cli-codex' };
  state.agents.push(validator);
  const draft = structuredClone(state.processes.find(item => item.id === processId)!);
  draft.tasks = draft.tasks.slice(0, 1); draft.edges = [];
  draft.acceptance_rule = { type: 'agent', version: 1, agent_id: validator.id, rubric: 'Check candidate evidence.' };
  applyCommand(state, { type: 'process.save', payload: { process: draft }, expected_revision: draft.revision, idempotency_key: randomUUID() });
  command(state, 'process.publish', { process_id: processId });
  const runId = command(state, 'process.start', { process_id: processId, input: 'Original evidence' }).result.run_id!;
  until(state, () => current(state, runId).tasks[0].status === 'queued');
  const candidate = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  completeCliInvocation(state, { ...result(candidate), output: 'Candidate deliverable' });
  until(state, () => current(state, runId).tasks.some(task => task.validates_task_run_id && task.status === 'queued'));
  const run = current(state, runId); assert.equal(run.tasks[0].status, 'settling');
  const review = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.equal(review.runner_kind, 'codex_cli');
  assert.match(review.prompt, /Candidate deliverable/); assert.match(review.prompt, /Original evidence/);
  completeCliInvocation(state, { ...result(review), output: JSON.stringify({ verdict: 'accept', reason: 'Evidence is sufficient.' }) });
  until(state, () => current(state, runId).tasks[0].status === 'succeeded');
  assert.equal(run.tasks[0].validations?.[0].reason, 'Evidence is sufficient.');
  assert.equal(state.cli_results?.length, 2); assert.equal(run.unknown_cost_invocations, 2);
  assert.equal(state.ledger.length, 0);
});

test('project handoff agent review uses a separate CLI invocation and reported usage', () => {
  const state = seedState(); command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true, max_calls_per_run: 4 });
  const processId = command(state, 'cli.create_example', {}).result.id;
  const reviewer = { ...structuredClone(state.agents[1]), id: 'project-cli-validator', model_id: 'cli-codex' }; state.agents.push(reviewer);
  const draft = structuredClone(state.processes.find(item => item.id === processId)!); draft.tasks = draft.tasks.slice(0, 1); draft.edges = [];
  applyCommand(state, { type: 'process.save', payload: { process: draft }, expected_revision: draft.revision, idempotency_key: randomUUID() }); command(state, 'process.publish', { process_id: processId });
  const flowId = command(state, 'project_flow.save', { flow: { project_id: draft.project_id, name: 'CLI review', process_ids: [processId], edges: [], acceptance_type: 'agent', acceptance_agent_id: reviewer.id, acceptance_rubric: 'Check the deliverable.' } }).result.id;
  const flowRunId = command(state, 'project_flow.start', { flow_id: flowId, input: 'Assess this project.' }).result.id;
  until(state, () => state.runs.some(run => run.process_id === processId && run.tasks[0].status === 'queued'));
  const candidate = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  completeCliInvocation(state, { ...result(candidate), output: 'A candidate deliverable.' });
  until(state, () => state.runs.some(run => run.flow_review?.flow_run_id === flowRunId && run.tasks[0].status === 'queued'));
  const review = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.equal(review.runner_kind, 'codex_cli'); assert.match(review.prompt, /A candidate deliverable/);
  completeCliInvocation(state, { ...result(review), output: JSON.stringify({ verdict: 'accept', reason: 'Accepted.' }) });
  until(state, () => state.project_flow_runs!.find(flow => flow.id === flowRunId)!.status === 'succeeded');
  const node = state.project_flow_runs!.find(flow => flow.id === flowRunId)!.nodes[0];
  assert.equal(node.validation?.reviewer_run_id, review.run_id); assert.equal(node.validation?.status, 'accepted');
  assert.equal(state.cli_results?.length, 2); assert.equal(state.ledger.length, 0);
  const metrics = captureMetricsForRuns(state, [current(state, candidate.run_id), current(state, review.run_id)], '');
  assert.equal(metrics.find(metric => metric.id === 'deliverable_coverage')?.denominator, 1);
  assert.equal(metrics.find(metric => metric.id === 'cli_cost')?.coverage_denominator, 2);
  assert.deepEqual(metrics.find(metric => metric.id === 'deliverable_coverage')?.run_ids, [candidate.run_id]);
  assert.deepEqual(metrics.find(metric => metric.id === 'cli_cost')?.run_ids, [candidate.run_id, review.run_id]);
});

test('unit agent closure review receives accepted CLI evidence and missing-cost coverage', () => {
  const state = seedState(); command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true, max_calls_per_run: 4 });
  const reviewer = { ...structuredClone(state.agents[1]), id: 'closure-cli-validator', model_id: 'cli-codex' }; state.agents.push(reviewer);
  const scope = state.scopes.find(item => item.id === 'scope-research')!;
  applyCommand(state, { type: 'scope.closure_rule', payload: { scope_id: scope.id, type: 'agent', agent_id: reviewer.id, rubric: 'Check deliverables and missing costs.' }, expected_revision: scope.revision, idempotency_key: randomUUID() });
  state.scopes.find(item => item.id === 'scope-research')!.metric_rules = [{ id: 'cli_cost', version: 1, threshold: 5, comparison: 'maximum' }];
  const processId = command(state, 'cli.create_example', {}).result.id; const draft = structuredClone(state.processes.find(item => item.id === processId)!); draft.tasks = draft.tasks.slice(0, 1); draft.edges = [];
  applyCommand(state, { type: 'process.save', payload: { process: draft }, expected_revision: draft.revision, idempotency_key: randomUUID() }); command(state, 'process.publish', { process_id: processId });
  const flowId = command(state, 'project_flow.save', { flow: { project_id: draft.project_id, name: 'CLI closure', process_ids: [processId], edges: [] } }).result.id;
  const flowRunId = command(state, 'project_flow.start', { flow_id: flowId, input: 'Assess this project.' }).result.id;
  until(state, () => state.runs.some(run => run.process_id === processId && run.tasks[0].status === 'queued'));
  const candidate = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!; completeCliInvocation(state, { ...result(candidate), output: 'Completed deliverable.' });
  until(state, () => state.runs.some(run => run.flow_review?.kind === 'closure' && run.tasks[0].status === 'queued'));
  const review = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.match(review.prompt, /Completed deliverable/); assert.match(review.prompt, /0 of 1 dispatched calls have estimates/);
  completeCliInvocation(state, { ...result(review), output: JSON.stringify({ verdict: 'accept', reason: 'Reviewed with missing-cost coverage.' }) });
  until(state, () => state.project_flow_runs!.find(flow => flow.id === flowRunId)!.closure_validation?.status === 'insufficient_evidence');
  const closure = state.project_flow_runs!.find(flow => flow.id === flowRunId)!;
  assert.equal(closure.closure_validation?.reviewer_run_id, review.run_id); assert.equal(closure.status, 'waiting_human');
  assert.match(closure.closure_validation!.reason, /metric threshold/);
});

test('periodic unit CLI review cannot accept an unassessable cost threshold', () => {
  const state = seedState(); command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true, max_calls_per_run: 4 });
  const reviewer = { ...structuredClone(state.agents[1]), id: 'period-cli-validator', model_id: 'cli-codex' }; state.agents.push(reviewer);
  const scope = state.scopes.find(item => item.id === 'scope-research')!;
  applyCommand(state, { type: 'scope.review_rule', payload: { scope_id: scope.id, type: 'agent', agent_id: reviewer.id, rubric: 'Assess this period.' }, expected_revision: scope.revision, idempotency_key: randomUUID() });
  state.scopes.find(item => item.id === 'scope-research')!.metric_rules = [{ id: 'cli_cost', version: 1, threshold: 5, comparison: 'maximum' }];
  const processId = command(state, 'cli.create_example', {}).result.id; const draft = structuredClone(state.processes.find(item => item.id === processId)!);
  draft.owner_scope_id = 'scope-research'; draft.tasks = draft.tasks.slice(0, 1); draft.edges = [];
  applyCommand(state, { type: 'process.save', payload: { process: draft }, expected_revision: draft.revision, idempotency_key: randomUUID() }); command(state, 'process.publish', { process_id: processId });
  const runId = command(state, 'process.start', { process_id: processId, input: 'A period task.' }).result.id;
  until(state, () => current(state, runId).tasks[0].status === 'queued');
  const work = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!; completeCliInvocation(state, { ...result(work), output: 'Completed work.' });
  until(state, () => current(state, runId).status === 'succeeded');
  const reviewId = command(state, 'unit_review.create', { scope_id: 'scope-research', period_start: new Date(Date.now() - 86400000).toISOString(), period_end: new Date(Date.now() + 2 * 86400000).toISOString() }).result.id;
  until(state, () => state.runs.some(run => run.unit_review?.review_id === reviewId && run.tasks[0].status === 'queued'));
  const request = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.match(request.prompt, /Completed work/); assert.match(request.prompt, /0 of 1 dispatched calls have estimates/);
  completeCliInvocation(state, { ...result(request), output: JSON.stringify({ verdict: 'accept', reason: 'Looks fine.' }) });
  until(state, () => state.unit_reviews!.find(item => item.id === reviewId)!.status !== 'pending');
  const review = state.unit_reviews!.find(item => item.id === reviewId)!;
  assert.equal(review.status, 'insufficient_evidence'); assert.match(review.reason, /metric threshold/);
  assert.equal(state.cli_results?.length, 2); assert.equal(state.ledger.length, 0);
});

test('CLI validator cannot dispatch a stale candidate', () => {
  const state = seedState();
  command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true, max_calls_per_run: 4 });
  const processId = command(state, 'cli.create_example', {}).result.id;
  const validator = { ...structuredClone(state.agents[1]), id: 'cli-validator', model_id: 'cli-codex' }; state.agents.push(validator);
  const draft = structuredClone(state.processes.find(item => item.id === processId)!); draft.tasks = draft.tasks.slice(0, 1); draft.edges = [];
  draft.acceptance_rule = { type: 'agent', version: 1, agent_id: validator.id, rubric: 'Check evidence.' };
  applyCommand(state, { type: 'process.save', payload: { process: draft }, expected_revision: draft.revision, idempotency_key: randomUUID() });
  command(state, 'process.publish', { process_id: processId });
  const runId = command(state, 'process.start', { process_id: processId, input: 'Evidence' }).result.run_id!;
  until(state, () => current(state, runId).tasks[0].status === 'queued');
  const request = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  completeCliInvocation(state, { ...result(request), output: 'Candidate' });
  until(state, () => current(state, runId).tasks.some(task => task.validates_task_run_id && task.status === 'queued'));
  current(state, runId).tasks[0].output = 'Changed candidate';
  assert.equal(claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli']), null);
  until(state, () => current(state, runId).tasks[0].status === 'awaiting_validation');
  assert.equal(current(state, runId).tasks[0].validations?.at(-1)?.verdict, 'insufficient_evidence');
  step(state);
  assert.equal(current(state, runId).tasks.find(task => task.validates_task_run_id)?.status, 'cancelled');
});

test('CLI team accounts for planning, admitted worker and synthesis under one allowance', () => {
  const state = seedState();
  command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true, max_calls_per_run: 3 });
  for (const scope of state.scopes) command(state, 'policy.save', { scope_id: scope.id, execution_mode: 'cli_test', constraints: { ...scope.cli_constraints!, max_dynamic_tasks: 2 } });
  const processId = command(state, 'cli.create_example', {}).result.id;
  const worker = { ...structuredClone(state.agents[1]), id: 'cli-team-worker', model_id: 'cli-codex' }; state.agents.push(worker);
  const draft = structuredClone(state.processes.find(item => item.id === processId)!);
  draft.tasks = draft.tasks.slice(0, 1); draft.edges = []; draft.constraints.max_dynamic_tasks = 2;
  draft.tasks[0].constraints.max_dynamic_tasks = 2;
  draft.tasks[0].team = { worker_agent_ids: [worker.id], max_workers: 1, concurrency: 1, max_calls: 3, deadline_seconds: 600 };
  applyCommand(state, { type: 'process.save', payload: { process: draft }, expected_revision: draft.revision, idempotency_key: randomUUID() });
  command(state, 'process.publish', { process_id: processId });
  const runId = command(state, 'process.start', { process_id: processId, input: 'Assess the opportunity' }).result.run_id!;
  const now = () => new Date(clocks.get(state)!);
  until(state, () => current(state, runId).tasks[0].status === 'queued');
  const planning = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'], now())!;
  assert.match(planning.prompt, /TEAM PLANNING/);
  const optional = structuredClone(state); let optionalTime = now().getTime();
  completeCliInvocation(optional, { ...result(planning), output: JSON.stringify({ action: 'delegate', workers: [{ agent_id: worker.id, question: 'Optional check', input_ids: ['task-input'], required: false }] }) }, new Date(optionalTime));
  for (let i = 0; i < 30 && !current(optional, runId).tasks.some(task => task.team_worker && task.status === 'queued'); i++) tick(optional, new Date(optionalTime += 1000));
  const optionalCall = claimCliInvocation(optional, 'worker', ['claude_cli', 'codex_cli'], new Date(optionalTime)); assert.ok(optionalCall);
  completeCliInvocation(optional, { ...result(optionalCall), status: 'failed', output: null, error: 'Optional check failed.', exit_code: 1 }, new Date(optionalTime));
  for (let i = 0; i < 30 && !(current(optional, runId).tasks[0].team_execution?.phase === 'synthesizing' && current(optional, runId).tasks[0].status === 'queued'); i++) tick(optional, new Date(optionalTime += 1000));
  const optionalSynthesis = claimCliInvocation(optional, 'worker', ['claude_cli', 'codex_cli'], new Date(optionalTime)); assert.ok(optionalSynthesis);
  assert.match(optionalSynthesis.prompt, /Optional check/); assert.match(optionalSynthesis.prompt, /failed/);
  completeCliInvocation(optional, { ...result(optionalSynthesis), output: 'Recommendation with the optional check unavailable.' }, new Date(optionalTime));
  for (let i = 0; i < 30 && current(optional, runId).status !== 'succeeded'; i++) tick(optional, new Date(optionalTime += 1000));
  assert.equal(current(optional, runId).status, 'succeeded');
  assert.equal(current(optional, runId).tasks.find(task => task.team_worker)?.status, 'failed');
  assert.match(flowEvidenceText(current(optional, runId), true), /Recorded team evidence/);
  assert.match(flowEvidenceText(current(optional, runId)), /Optional check/);
  assert.match(flowEvidenceText(current(optional, runId)), /failed/);
  const legacyRun = structuredClone(current(optional, runId));
  delete legacyRun.tasks[0].team_execution!.evidence_version;
  assert.equal(flowEvidenceText(legacyRun), legacyRun.tasks[0].output);
  assert.doesNotMatch(flowEvidenceText(legacyRun), /Recorded team evidence/);
  current(optional, runId).process_snapshot!.owner_scope_id = 'scope-research';
  const reviewScope = optional.scopes.find(scope => scope.id === 'scope-research')!;
  applyCommand(optional, { type: 'scope.review_rule', payload: { scope_id: reviewScope.id, type: 'agent', agent_id: worker.id, rubric: 'Consider unavailable worker evidence.' }, expected_revision: reviewScope.revision, idempotency_key: randomUUID() });
  const unitReviewId = command(optional, 'unit_review.create', { scope_id: reviewScope.id, period_start: '2020-01-01T00:00:00.000Z', period_end: '2100-01-01T00:00:00.000Z' }).result.id;
  const evidence = optional.unit_reviews!.find(review => review.id === unitReviewId)!.evidence![0].outputs[0].team_evidence;
  assert.equal(evidence?.workers[0].status, 'failed'); assert.equal(evidence?.workers[0].required, false);
  const unitReviewer = optional.runs.find(run => run.id === optional.unit_reviews!.find(review => review.id === unitReviewId)!.reviewer_run_id)!;
  assert.match(unitReviewer.input, /Optional check/); assert.match(unitReviewer.input, /failed/);
  const staleTeamEvidence = structuredClone(optional);
  current(staleTeamEvidence, runId).tasks.find(task => task.team_worker)!.status = 'succeeded';
  tick(staleTeamEvidence, new Date(optionalTime += 1000));
  assert.equal(staleTeamEvidence.unit_reviews!.find(review => review.id === unitReviewId)!.status, 'insufficient_evidence');
  assert.ok(staleTeamEvidence.runs.find(run => run.id === unitReviewer.id)!.stop_intent);
  completeCliInvocation(state, { ...result(planning), output: JSON.stringify({ action: 'delegate', workers: [{ agent_id: worker.id, question: 'Check the main risk', input_ids: ['task-input'], required: true }] }) }, now());
  until(state, () => current(state, runId).tasks.some(task => task.team_worker && task.status === 'queued'));
  const expired = structuredClone(state);
  const pastDeadline = new Date(Date.parse(current(expired, runId).tasks[0].team_execution!.deadline_at) + 1);
  assert.equal(claimCliInvocation(expired, 'worker', ['claude_cli', 'codex_cli'], pastDeadline), null);
  tick(expired, pastDeadline);
  assert.equal(current(expired, runId).tasks.find(task => task.team_worker)?.status, 'blocked');
  const workerCall = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'], now())!;
  assert.equal(workerCall.runner_kind, 'codex_cli'); assert.match(workerCall.prompt, /Assess the opportunity/);
  const revised = structuredClone(state); let revisedTime = now().getTime();
  completeCliInvocation(revised, { ...result(workerCall), status: 'failed', output: null, error: 'Worker failed.', exit_code: 1 }, new Date(revisedTime));
  for (let i = 0; i < 30 && current(revised, runId).tasks[0].team_execution?.phase !== 'blocked'; i++) tick(revised, new Date(revisedTime += 1000));
  assert.equal(current(revised, runId).tasks[0].team_execution?.phase, 'blocked');
  command(revised, 'team.revise_plan', { run_id: runId, task_run_id: current(revised, runId).tasks[0].id, worker_ids: [], reason: 'Proceed without the failed worker.' });
  for (let i = 0; i < 30 && current(revised, runId).tasks[0].status !== 'queued'; i++) tick(revised, new Date(revisedTime += 1000));
  const revisedSynthesis = claimCliInvocation(revised, 'worker', ['claude_cli', 'codex_cli'], new Date(revisedTime));
  assert.ok(revisedSynthesis); assert.match(revisedSynthesis.prompt, /Proceed without the failed worker/);
  completeCliInvocation(revised, { ...result(revisedSynthesis), output: 'Recommendation with the stated limitation.' }, new Date(revisedTime));
  for (let i = 0; i < 30 && current(revised, runId).status !== 'succeeded'; i++) tick(revised, new Date(revisedTime += 1000));
  assert.equal(current(revised, runId).status, 'succeeded'); assert.equal(revised.cli_results?.length, 3);
  completeCliInvocation(state, { ...result(workerCall), output: 'Risk: untested demand.' }, now());
  until(state, () => current(state, runId).tasks[0].team_execution?.phase === 'synthesizing' && current(state, runId).tasks[0].status === 'queued');
  const synthesis = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'], now())!;
  assert.match(synthesis.prompt, /TEAM SYNTHESIS/); assert.match(synthesis.prompt, /untested demand/);
  completeCliInvocation(state, { ...result(synthesis), output: 'Test demand before building.' }, now());
  until(state, () => current(state, runId).status === 'succeeded');
  const run = current(state, runId);
  assert.equal(run.tasks[0].output, 'Test demand before building.');
  assert.equal(run.tasks.filter(task => task.team_worker).length, 1);
  assert.equal(state.cli_results?.length, 3); assert.equal(run.unknown_cost_invocations, 3);
});

test('two CLI team workers obey team concurrency and the current workspace limit', () => {
  const state = seedState();
  command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true, max_calls_per_run: 4, max_concurrent_calls: 1 });
  for (const scope of state.scopes) command(state, 'policy.save', { scope_id: scope.id, execution_mode: 'cli_test', constraints: { ...scope.cli_constraints!, max_dynamic_tasks: 2 } });
  const processId = command(state, 'cli.create_example', {}).result.id;
  const worker = { ...structuredClone(state.agents[1]), id: 'parallel-worker', model_id: 'cli-codex' }; state.agents.push(worker);
  const draft = structuredClone(state.processes.find(item => item.id === processId)!);
  draft.tasks = draft.tasks.slice(0, 1); draft.edges = []; draft.constraints.max_dynamic_tasks = 2;
  draft.tasks[0].constraints.max_dynamic_tasks = 2;
  draft.tasks[0].team = { worker_agent_ids: [worker.id], max_workers: 2, concurrency: 2, max_calls: 4, deadline_seconds: 600 };
  applyCommand(state, { type: 'process.save', payload: { process: draft }, expected_revision: draft.revision, idempotency_key: randomUUID() });
  command(state, 'process.publish', { process_id: processId });
  const runId = command(state, 'process.start', { process_id: processId, input: 'Assess the opportunity' }).result.run_id!;
  const now = () => new Date(clocks.get(state)!);
  until(state, () => current(state, runId).tasks[0].status === 'queued');
  const planning = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'], now())!;
  const directState = structuredClone(state);
  completeCliInvocation(directState, { ...result(planning), output: JSON.stringify({ action: 'finish', output: 'A direct recommendation.' }) }, now());
  let directTime = now().getTime();
  for (let i = 0; i < 30 && current(directState, runId).status !== 'succeeded'; i++) tick(directState, new Date(directTime += 1000));
  const direct = current(directState, runId);
  assert.equal(direct.status, 'succeeded');
  assert.equal(direct.tasks[0].output, 'A direct recommendation.');
  assert.equal(direct.tasks[0].team_execution?.phase, 'complete');
  assert.equal(direct.tasks.filter(task => task.team_worker).length, 0);
  assert.equal(directState.cli_results?.length, 1);
  assert.equal(claimCliInvocation(directState, 'worker', ['claude_cli', 'codex_cli'], new Date(directTime)), null);
  const zeroWorkerState = structuredClone(state);
  completeCliInvocation(zeroWorkerState, { ...result(planning), output: JSON.stringify({ action: 'delegate', workers: [] }) }, now());
  let zeroTime = now().getTime();
  for (let i = 0; i < 20 && !(current(zeroWorkerState, runId).tasks[0].team_execution?.phase === 'synthesizing' && current(zeroWorkerState, runId).tasks[0].status === 'queued'); i++) tick(zeroWorkerState, new Date(zeroTime += 1000));
  assert.equal(current(zeroWorkerState, runId).tasks[0].team_execution?.worker_ids.length, 0);
  const zeroSynthesis = claimCliInvocation(zeroWorkerState, 'worker', ['claude_cli', 'codex_cli'], new Date(zeroTime));
  assert.ok(zeroSynthesis); assert.match(zeroSynthesis.prompt, /TEAM SYNTHESIS/);
  const workers = ['Demand', 'Cost'].map(question => ({ agent_id: worker.id, question, input_ids: ['task-input'], required: true }));
  completeCliInvocation(state, { ...result(planning), output: JSON.stringify({ action: 'delegate', workers }) }, now());
  until(state, () => current(state, runId).tasks.filter(task => task.team_worker && task.status === 'queued').length === 2);
  const first = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'], now())!;
  assert.equal(claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'], now()), null);
  command(state, 'cli.configure', { enabled: true, max_concurrent_calls: 2 });
  const second = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'], now())!;
  assert.notEqual(first.task_run_id, second.task_run_id);
  const revised = structuredClone(state); let revisedTime = now().getTime();
  completeCliInvocation(revised, { ...result(first), output: 'Demand evidence retained.' }, new Date(revisedTime));
  completeCliInvocation(revised, { ...result(second), status: 'failed', output: null, error: 'Cost check failed.', exit_code: 1 }, new Date(revisedTime));
  for (let i = 0; i < 30 && current(revised, runId).tasks[0].team_execution?.phase !== 'blocked'; i++) tick(revised, new Date(revisedTime += 1000));
  assert.equal(current(revised, runId).tasks[0].team_execution?.phase, 'blocked');
  command(revised, 'team.revise_plan', { run_id: runId, task_run_id: current(revised, runId).tasks[0].id, worker_ids: [first.task_run_id], reason: 'Use demand evidence and disclose the missing cost check.' });
  for (let i = 0; i < 30 && current(revised, runId).tasks[0].status !== 'queued'; i++) tick(revised, new Date(revisedTime += 1000));
  const revisedSynthesis = claimCliInvocation(revised, 'worker', ['claude_cli', 'codex_cli'], new Date(revisedTime)); assert.ok(revisedSynthesis);
  assert.match(revisedSynthesis.prompt, /Demand evidence retained/); assert.match(revisedSynthesis.prompt, /missing cost check/);
  completeCliInvocation(revised, { ...result(revisedSynthesis), output: 'Recommendation with the cost limitation.' }, new Date(revisedTime));
  for (let i = 0; i < 30 && current(revised, runId).status !== 'succeeded'; i++) tick(revised, new Date(revisedTime += 1000));
  assert.equal(current(revised, runId).status, 'succeeded');
  assert.deepEqual(current(revised, runId).tasks[0].team_execution?.revisions?.[0].retained_worker_ids, [first.task_run_id]);
  assert.equal(revised.cli_results?.length, 4);
  command(state, 'cli.configure', { enabled: true, max_concurrent_calls: 1 });
  completeCliInvocation(state, { ...result(first), output: 'Demand evidence' }, now());
  assert.equal(claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'], now()), null);
  completeCliInvocation(state, { ...result(second), output: 'Cost evidence' }, now());
  until(state, () => current(state, runId).tasks[0].team_execution?.phase === 'synthesizing' && current(state, runId).tasks[0].status === 'queued');
  const synthesis = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'], now())!;
  assert.match(synthesis.prompt, /Demand evidence/); assert.match(synthesis.prompt, /Cost evidence/);
  completeCliInvocation(state, { ...result(synthesis), output: 'Combined recommendation' }, now());
  until(state, () => current(state, runId).status === 'succeeded');
  assert.equal(state.cli_results?.length, 4);
});

test('actual Claude and Codex output reaches human-gated local finalization without synthetic fees', () => {
  const { state, runId } = fixture();
  const first = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.equal(first.runner_kind, 'claude_cli');
  completeCliInvocation(state, result(first, '0.012'));
  until(state, () => current(state, runId).tasks[1].attempts.some(attempt => attempt.invocations.some(invocation => invocation.status === 'prepared')));
  const second = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.equal(second.runner_kind, 'codex_cli');
  assert.ok(second.prompt.includes('Actual adapter fixture text for claude_cli.'));
  completeCliInvocation(state, result(second));
  until(state, () => current(state, runId).approvals.some(approval => approval.status === 'pending'));
  let run = current(state, runId);
  const approval = run.approvals.find(item => item.status === 'pending')!;
  assert.equal(run.tasks[2].attempts.length, 0);
  command(state, 'approval.decide', { approval_id: approval.id, target_hash: approval.target_hash, decision: 'approve' });
  until(state, () => current(state, runId).status === 'succeeded');
  run = current(state, runId);
  assert.equal(state.cli_results!.length, 2);
  assert.equal(state.ledger.length, 0);
  assert.equal(run.cost_usd, '0.012');
  assert.equal(run.cost_status, 'partial');
  assert.equal(run.unknown_cost_invocations, 1);
  assert.equal(run.tasks[2].cost_status, 'not_applicable');
  assert.ok(run.tasks[2].output!.includes('Actual adapter fixture text for codex_cli.'));
  assert.equal(run.tasks[1].attempts[0].invocations[0].reported_model, null);
});

test('a hard CLI guard introduced and removed before claim remains restrictive for that active run', () => {
  const { state, runId } = fixture();
  const scope = state.scopes.find(item => item.kind === 'workspace')!;
  command(state, 'policy.save', { scope_id: scope.id, execution_mode: 'cli_test', constraints: { ...scope.cli_constraints!, max_output_tokens: 100 } });
  const currentScope = state.scopes.find(item => item.id === scope.id)!;
  command(state, 'policy.save', { scope_id: scope.id, execution_mode: 'cli_test', constraints: { ...currentScope.cli_constraints!, max_output_tokens: null } });
  assert.equal(claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli']), null);
  step(state);
  const task = current(state, runId).tasks[0];
  assert.equal(task.status, 'blocked');
  assert.equal(task.policy_snapshot.enforcement?.output_tokens, 'unsupported');
  assert.equal(task.attempts[0].invocations[0].status, 'cancelled');
  assert.equal(state.cli_results!.length, 0);
});

test('the per-run call allowance counts completed actual requests and does not reset between tasks', () => {
  const { state, runId } = fixture(1);
  const request = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  completeCliInvocation(state, result(request));
  until(state, () => current(state, runId).tasks[1].status === 'blocked');
  assert.equal(claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli']), null);
  assert.equal(current(state, runId).tasks[1].attempts.length, 0);
  assert.equal(state.cli_results!.length, 1);
});

test('cancelled or orphaned CLI work waits for evidence and never creates a simulated charge', () => {
  const { state, runId } = fixture();
  const request = claimCliInvocation(state, 'old-worker', ['claude_cli', 'codex_cli'])!;
  command(state, 'run.cancel', { run_id: runId });
  for (let i = 0; i < 5; i++) step(state);
  assert.equal(current(state, runId).status, 'cancel_requested');
  assert.equal(state.cli_results!.length, 0);
  assert.equal(recoverCliInvocations(state, 'new-worker'), true);
  assert.equal(current(state, runId).status, 'reconciling');
  assert.equal(claimCliInvocation(state, 'new-worker', ['claude_cli', 'codex_cli']), null);
  completeCliInvocation(state, { ...result(request), status: 'cancelled', output: null, input_tokens: null, output_tokens: null, cached_input_tokens: null, error: 'Owned child closed after cancellation.' });
  until(state, () => current(state, runId).status === 'cancelled');
  assert.equal(state.ledger.length, 0);
  assert.equal(current(state, runId).cost_status, 'unavailable');
});

test('CLI configuration rejects unsupported ranges and flag-shaped models without committing changes', () => {
  const state = seedState();
  command(state, 'cli.configure', { enabled: true });
  for (const invalid of [
    { timeout_seconds: 29 }, { timeout_seconds: 301 }, { timeout_seconds: 30.5 },
    { soft_budget_usd: '0.009' }, { soft_budget_usd: '5.01' }, { soft_budget_usd: 0.25 },
    { soft_budget_usd: '0.1234567890123456789' },
    { requested_models: { claude_cli: '--dangerous-flag' } },
    { requested_models: { codex_cli: 'a'.repeat(122) } },
  ]) {
    const before = structuredClone(state);
    assert.throws(() => command(state, 'cli.configure', { enabled: true, ...invalid }), error => (error as { code?: string }).code === 'INVALID_CONFIGURATION');
    assert.deepEqual(state, before);
  }
  command(state, 'cli.configure', { enabled: true, timeout_seconds: 30, soft_budget_usd: '0.010000000000000000' });
  assert.equal(state.cli!.settings.timeout_seconds, 30);
  assert.equal(state.cli!.settings.soft_budget_usd, '0.01');
});

test('verified child close releases local capacity without retrying an uncertain CLI invocation', () => {
  for (const closed of [false, true]) {
    const { state, runId } = fixture();
    const request = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
    const evidence = { ...result(request), status: 'unknown' as const, error: 'Remote usage remains uncertain.', process_closed: closed };
    completeCliInvocation(state, evidence);
    assert.equal(current(state, runId).status, 'reconciling');
    const started = command(state, 'process.start', { process_id: current(state, runId).process_id, execution_mode: 'cli_test', input: 'A separate authorized text-only test.' });
    const nextId = started.result.run_id!;
    until(state, () => current(state, nextId).tasks.some(task => task.attempts.some(attempt => attempt.invocations.some(invocation => invocation.status === 'prepared'))));
    const next = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli']);
    if (closed) { assert.ok(next); assert.equal(next.run_id, nextId); assert.notEqual(next.invocation_id, request.invocation_id); }
    else assert.equal(next, null, 'unknown child state keeps a conservative local capacity hold');
    assert.equal(current(state, runId).tasks[0].attempts[0].invocations[0].status, 'reconciling');
    assert.equal(state.cli_results!.length, 1);
  }
});
