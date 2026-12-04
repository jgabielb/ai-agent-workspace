import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, tick } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import { captureUnitMetrics } from '../server/unit-metrics.js';
import type { LocalCommand, State, TaskAttempt } from '../src/shared.js';

const send = (state: State, type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;

test('periodic unit agent review pins evidence and metrics and records its own simulated usage', () => {
  const state = seedState(); const draft = structuredClone(state.processes[0]); draft.owner_scope_id = 'scope-research'; draft.tasks = draft.tasks.slice(0, 1); draft.edges = [];
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const sourceId = send(state, 'process.start', { process_id: draft.id, input: 'Deliver' });
  const source = state.runs.find(run => run.id === sourceId)!; source.status = 'succeeded'; source.created_at = '2026-01-01T01:00:00.000Z'; source.ended_at = '2026-01-02T01:00:00.000Z'; source.tasks[0].status = 'succeeded'; source.tasks[0].output = 'Period deliverable';
  const scope = state.scopes.find(item => item.id === 'scope-research')!;
  send(state, 'scope.review_rule', { scope_id: scope.id, type: 'agent', agent_id: state.agents[1].id, rubric: 'Check period results.' }, scope.revision);
  const reviewId = send(state, 'unit_review.create', { scope_id: scope.id, period_start: '2026-01-01T00:00:00.000Z', period_end: '2026-02-01T00:00:00.000Z' });
  const review = state.unit_reviews!.find(item => item.id === reviewId)!; const reviewerId = review.reviewer_run_id!;
  assert.equal(review.status, 'pending'); assert.equal(review.evidence?.[0].outputs[0].output, 'Period deliverable');
  assert.throws(() => send(state, 'unit_review.decide', { review_id: reviewId, target_hash: review.target_hash, decision: 'accept', reason: 'Manual override' }), /still running|override/);
  const stale = structuredClone(state); stale.runs.find(run => run.id === sourceId)!.tasks[0].output = 'Changed'; tick(stale, new Date(Date.now() + 1000));
  assert.equal(stale.unit_reviews!.find(item => item.id === reviewId)!.status, 'insufficient_evidence');
  assert.ok(stale.runs.find(run => run.id === reviewerId)!.stop_intent);
  let now = Date.now() + 1000;
  for (let i = 0; i < 80 && state.unit_reviews!.find(item => item.id === reviewId)!.status === 'pending'; i++) tick(state, new Date(now += 1000));
  const complete = state.unit_reviews!.find(item => item.id === reviewId)!;
  assert.equal(complete.status, 'accepted'); assert.match(complete.reason, /Synthetic validator/);
  assert.ok(state.ledger.some(entry => entry.run_id === reviewerId));
  assert.equal(state.scopes.find(item => item.id === scope.id)?.kind, 'org_unit');
});

test('team workers are not counted as independent process deliverables', () => {
  const state = seedState();
  const draft = structuredClone(state.processes[0]); draft.owner_scope_id = 'scope-research';
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Review' });
  const run = state.runs.find(item => item.id === runId)!; run.created_at = '2026-01-01T01:00:00.000Z'; run.ended_at = '2026-01-02T01:00:00.000Z';
  const finalTask = run.tasks.find(task => !run.edges.some(edge => edge.source === task.id))!;
  finalTask.status = 'succeeded'; finalTask.output = 'Deliverable';
  run.tasks.push({ ...structuredClone(finalTask), id: 'team-worker', team_worker: { leader_task_run_id: finalTask.id, required: true }, status: 'failed', output: null });
  const coverage = captureUnitMetrics(state, 'scope-research', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z').find(item => item.id === 'deliverable_coverage')!;
  assert.equal(coverage.numerator, 1); assert.equal(coverage.denominator, 1);
});

test('first-pass acceptance includes rejected and reworked tasks in its denominator', () => {
  const state = seedState(); const draft = structuredClone(state.processes[0]); draft.owner_scope_id = 'scope-research';
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Review' });
  const run = state.runs.find(item => item.id === runId)!; run.created_at = '2026-01-01T01:00:00.000Z'; run.ended_at = '2026-01-02T01:00:00.000Z';
  const record = (verdict: 'accept' | 'reject' | 'request_changes') => ({ rule: { type: 'script' as const, version: 1 }, target_hash: 'hash', verdict, reason: 'reviewed', recorded_at: run.ended_at! });
  run.tasks[0].validations = [record('accept')];
  run.tasks[1].validations = [record('reject')];
  run.tasks[2].validations = [record('request_changes'), record('accept')];
  const metric = captureUnitMetrics(state, 'scope-research', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z').find(item => item.id === 'first_pass_acceptance')!;
  assert.equal(metric.numerator, 1); assert.equal(metric.denominator, 3); assert.equal(metric.value, 1 / 3); assert.equal(metric.definition_version, 3);
});

test('unit review captures versioned evidence and keeps unreported CLI cost unavailable', () => {
  const state = seedState();
  const draft = structuredClone(state.processes[0]);
  draft.owner_scope_id = 'scope-research';
  send(state, 'process.save', { process: draft }, draft.revision);
  send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Review metrics' });
  const run = state.runs.find(item => item.id === runId)!;
  run.execution_mode = 'cli_test';
  run.created_at = '2026-01-01T01:00:00.000Z';
  run.ended_at = '2026-01-02T01:00:00.000Z';
  run.status = 'succeeded';
  run.tasks[0].attempts = [{ id: 'a', number: 1, status: 'succeeded', started_at: run.created_at, ended_at: run.ended_at, error: null, invocations: [{ id: 'call', runner_kind: 'codex_cli', dispatch_token: 'token', status: 'succeeded', model_id: 'cli-codex', reserved_usd: '0', cost_usd: '0', input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, started_at: run.created_at, ended_at: run.ended_at }] }] as TaskAttempt[];
  const id = send(state, 'unit_review.create', { scope_id: 'scope-research', period_start: '2026-01-01T00:00:00.000Z', period_end: '2026-02-01T00:00:00.000Z' });
  const review = state.unit_reviews!.find(item => item.id === id)!;
  const cost = review.metrics.find(metric => metric.id === 'cli_cost')!;
  assert.equal(cost.value, null);
  assert.equal(cost.coverage, '0 of 1 dispatched calls have estimates');
  assert.equal(cost.coverage_numerator, 0);
  assert.equal(cost.coverage_denominator, 1);
  assert.deepEqual(cost.run_ids, [runId]);
  assert.equal(review.metrics.find(metric => metric.id === 'elapsed')?.value, 86400);
  assert.throws(() => send(state, 'unit_review.decide', { review_id: id, target_hash: 'stale', decision: 'accept', reason: 'Reviewed' }));
  send(state, 'unit_review.decide', { review_id: id, target_hash: review.target_hash, decision: 'accept', reason: 'Reviewed partial costs' });
  assert.equal(state.unit_reviews!.find(item => item.id === id)?.status, 'accepted');
});

test('partial CLI costs cannot satisfy a maximum threshold unless complete', () => {
  const state = seedState();
  const draft = structuredClone(state.processes[0]); draft.owner_scope_id = 'scope-research';
  send(state, 'process.save', { process: draft }, draft.revision);
  send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Test thresholds' });
  const run = state.runs.find(item => item.id === runId)!;
  run.execution_mode = 'cli_test'; run.created_at = '2026-01-01T01:00:00.000Z'; run.ended_at = '2026-01-02T01:00:00.000Z'; run.status = 'succeeded';
  const invocation = { status: 'succeeded', model_id: 'cli-codex', runner_kind: 'codex_cli', reserved_usd: '0', cost_usd: '0', input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, started_at: run.created_at, ended_at: run.ended_at } as const;
  run.tasks[0].attempts = [{ id: 'a', number: 1, status: 'succeeded', started_at: run.created_at, ended_at: run.ended_at, error: null, invocations: [{ ...invocation, id: 'known', dispatch_token: 'one' }, { ...invocation, id: 'unknown', dispatch_token: 'two' }] }];
  state.cli_results = [{ id: randomUUID(), invocation_id: 'known', run_id: runId, task_run_id: run.tasks[0].id, runner_kind: 'codex_cli', dispatch_token: 'one', status: 'succeeded', output: 'x', requested_model: null, reported_model: null, input_tokens: null, output_tokens: null, cached_input_tokens: null, cache_write_tokens: null, reasoning_tokens: null, cost_estimate_usd: '0.10', cost_basis: 'cli_reported_estimate', session_id: null, recorded_at: run.ended_at, duration_ms: 100, error: null, exit_code: 0, evidence_hash: 'evidence' }];
  const scope = state.scopes.find(item => item.id === 'scope-research')!;
  send(state, 'scope.metric_rules', { scope_id: scope.id, rules: [{ id: 'cli_cost', comparison: 'maximum', threshold: 0.25 }] }, scope.revision);
  const reviewId = send(state, 'unit_review.create', { scope_id: scope.id, period_start: '2026-01-01T00:00:00.000Z', period_end: '2026-02-01T00:00:00.000Z' });
  const metric = state.unit_reviews!.find(review => review.id === reviewId)!.metrics.find(item => item.id === 'cli_cost')!;
  assert.equal(metric.value, 0.1);
  assert.equal(metric.coverage_numerator, 1);
  assert.equal(metric.coverage_denominator, 2);
  assert.equal(metric.assessment, 'insufficient_evidence');
  assert.equal(metric.version, 1);
  const updatedScope = state.scopes.find(item => item.id === scope.id)!;
  send(state, 'scope.metric_rules', { scope_id: scope.id, rules: [{ id: 'cli_cost', comparison: 'maximum', threshold: 0.05 }] }, updatedScope.revision);
  const secondId = send(state, 'unit_review.create', { scope_id: scope.id, period_start: '2026-01-01T00:00:00.000Z', period_end: '2026-02-01T00:00:00.000Z' });
  const second = state.unit_reviews!.find(review => review.id === secondId)!.metrics.find(item => item.id === 'cli_cost')!;
  assert.equal(second.assessment, 'not_met');
  assert.equal(second.version, 2);
  assert.equal(state.unit_reviews!.find(review => review.id === reviewId)!.metrics.find(item => item.id === 'cli_cost')!.threshold, 0.25);
});

test('unit review records insufficient evidence and rework decisions without changing captured metrics', () => {
  const state = seedState();
  const reviewId = send(state, 'unit_review.create', { scope_id: 'scope-research', period_start: '2026-01-01T00:00:00.000Z', period_end: '2026-02-01T00:00:00.000Z' });
  let review = state.unit_reviews!.find(item => item.id === reviewId)!;
  const target = review.target_hash; const metrics = structuredClone(review.metrics);
  send(state, 'unit_review.decide', { review_id: reviewId, target_hash: target, decision: 'insufficient_evidence', reason: 'Missing provider costs' });
  review = state.unit_reviews!.find(item => item.id === reviewId)!;
  assert.equal(review.status, 'insufficient_evidence'); assert.deepEqual(review.metrics, metrics);
  assert.throws(() => send(state, 'unit_review.decide', { review_id: reviewId, target_hash: 'stale', decision: 'request_changes', reason: 'Gather evidence' }), /changed/);
  send(state, 'unit_review.decide', { review_id: reviewId, target_hash: target, decision: 'request_changes', reason: 'Gather evidence' });
  review = state.unit_reviews!.find(item => item.id === reviewId)!;
  assert.equal(review.status, 'changes_requested');
  assert.deepEqual(review.decisions?.map(item => item.decision), ['insufficient_evidence', 'request_changes']);
  assert.ok(review.decisions?.every(item => item.target_hash === target));
});

test('periodic review pins a metric script and preserves incomplete cost evidence', () => {
  const state = seedState();
  const script = { id: 'unit-budget', version: '1.0.0', name: 'Unit budget', checks: [{ when: 'metric_above', metric_id: 'cli_cost', threshold: 1, verdict: 'reject', reason: 'Over budget' }], otherwise: { verdict: 'accept', reason: 'Within budget' } };
  send(state, 'validator.import', { script });
  const scope = state.scopes.find(item => item.id === 'scope-research')!;
  send(state, 'scope.review_rule', { scope_id: scope.id, type: 'script', script_id: script.id, script_version: script.version }, scope.revision);
  const reviewId = send(state, 'unit_review.create', { scope_id: scope.id, period_start: '2026-01-01T00:00:00.000Z', period_end: '2026-02-01T00:00:00.000Z' });
  const review = state.unit_reviews!.find(item => item.id === reviewId)!;
  assert.equal(review.status, 'insufficient_evidence');
  assert.match(review.reason, /incomplete coverage|unavailable/);
  assert.equal(review.rule?.script_snapshot?.id, script.id);
  assert.throws(() => send(state, 'unit_review.decide', { review_id: reviewId, target_hash: review.target_hash, decision: 'accept', reason: 'Override' }), /cannot override/);
  const updated = state.scopes.find(item => item.id === scope.id)!;
  send(state, 'scope.review_rule', { scope_id: scope.id, type: 'human' }, updated.revision);
  assert.equal(state.unit_reviews!.find(item => item.id === reviewId)?.rule?.type, 'script');
  const next = send(state, 'unit_review.create', { scope_id: scope.id, period_start: '2026-02-01T00:00:00.000Z', period_end: '2026-03-01T00:00:00.000Z' });
  assert.equal(state.unit_reviews!.find(item => item.id === next)?.status, 'pending');
});
