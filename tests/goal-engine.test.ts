import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, claimCliInvocation, completeCliInvocation, processContentHash, snapshot, tick } from '../server/engine.js';
import { promptHash, renderTaskPrompt } from '../server/goal-context.js';
import { seedState } from '../server/seed.js';
import { emptyConstraints, type CliResultRecord, type CliRunnerRequest, type LocalCommand, type ProcessDefinition, type ProcessRun, type State, type TaskRun } from '../src/shared.js';

const clocks = new WeakMap<State, number>();
function command(state: State, type: LocalCommand['type'], payload: Record<string, unknown>) {
  let expected_revision: number | undefined;
  if (type === 'process.save') expected_revision = state.processes.find(process => process.id === (payload.process as ProcessDefinition)?.id)?.revision;
  if (type === 'process.publish') expected_revision = state.processes.find(process => process.id === payload.process_id)?.revision;
  if (type === 'agent.save') expected_revision = state.agents.find(agent => agent.id === (payload.agent as { id?: string })?.id)?.revision;
  return applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() });
}
function current(state: State, id: string): ProcessRun { return state.runs.find(run => run.id === id)!; }
function definition(state: State, id: string): ProcessDefinition { return state.processes.find(process => process.id === id)!; }
function step(state: State): void {
  const next = (clocks.get(state) ?? Date.now() + 3600000) + 1000;
  clocks.set(state, next); tick(state, new Date(next));
}
function until(state: State, predicate: () => boolean): void {
  for (let i = 0; i < 160 && !predicate(); i++) step(state);
  assert.ok(predicate(), 'Expected goal-context lifecycle state was reached.');
}
function publish(state: State, id: string): void { command(state, 'process.publish', { process_id: id }); }
function edit(state: State, id: string, update: (process: ProcessDefinition) => void): void {
  const draft = structuredClone(definition(state, id)); update(draft); command(state, 'process.save', { process: draft });
}
function create(state: State, name: string, goal: string, parent: string | null = null): string {
  const template = structuredClone(state.processes[0]);
  const id = command(state, 'process.create', { name, project_id: state.projects[0].id, goal, parent_process_id: parent }).result.id;
  edit(state, id, draft => {
    const ids = new Map(template.tasks.map(task => [task.id, randomUUID()]));
    draft.tasks = template.tasks.map(task => ({ ...task, id: ids.get(task.id)!, constraints: emptyConstraints() }));
    draft.edges = template.edges.map(edge => ({ id: randomUUID(), source: ids.get(edge.source)!, target: ids.get(edge.target)! }));
    draft.constraints = emptyConstraints();
  });
  publish(state, id); return id;
}
function start(state: State, processId: string, input = 'Run a focused experiment.'): string {
  return command(state, 'process.start', { process_id: processId, input }).result.run_id!;
}
function cliExample(state: State, goal?: string, parent_process_id?: string): string {
  command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true });
  return command(state, 'cli.create_example', { ...(goal === undefined ? {} : { goal }), ...(parent_process_id ? { parent_process_id } : {}) }).result.id;
}
function cliResult(request: CliRunnerRequest, output: string): CliResultRecord {
  return { id: randomUUID(), invocation_id: request.invocation_id, run_id: request.run_id, task_run_id: request.task_run_id,
    runner_kind: request.runner_kind, dispatch_token: request.dispatch_token, status: 'succeeded', output,
    requested_model: request.requested_model, reported_model: null, input_tokens: 100, output_tokens: 20,
    cached_input_tokens: 5, cache_write_tokens: null, reasoning_tokens: null, cost_estimate_usd: null, cost_basis: 'unavailable',
    session_id: null, recorded_at: new Date().toISOString(), duration_ms: 30, error: null, exit_code: 0, process_closed: true,
    evidence_hash: createHash('sha256').update(output).digest('hex') };
}

test('parent goals are pinned per publication while parent permissions and execution remain separate', () => {
  const state = seedState();
  const parent = create(state, 'Parent strategy', 'Improve the usefulness of a personal agent workspace.');
  edit(state, parent, process => { process.constraints.max_output_tokens = 100; process.constraints.budget_usd = '0'; process.constraints.require_approval = true; });
  publish(state, parent);
  const child = create(state, 'Child research', 'Validate one recurring workflow.', parent);
  const childVersion = structuredClone(definition(state, child).versions.at(-1)!);
  const runId = start(state, child);
  const initial = structuredClone(current(state, runId).context_snapshot);
  assert.equal(initial!.ancestors[0].goal, 'Improve the usefulness of a personal agent workspace.');
  assert.equal(initial!.process.goal, 'Validate one recurring workflow.');
  assert.equal(current(state, runId).tasks[0].policy_snapshot.max_output_tokens, 800);
  assert.equal(current(state, runId).tasks[0].policy_snapshot.require_approval, false);
  assert.equal(state.runs.some(run => run.process_id === parent), false, 'a context link never starts the parent');
  edit(state, parent, process => { process.goal = 'A newly published parent goal.'; }); publish(state, parent);
  assert.deepEqual(current(state, runId).context_snapshot, initial);
  assert.deepEqual(definition(state, child).versions.at(-1), childVersion);
  const stillPinned = start(state, child);
  assert.equal(current(state, stillPinned).context_snapshot!.ancestors[0].goal, initial!.ancestors[0].goal);
  publish(state, child);
  const adopted = start(state, child);
  assert.equal(current(state, adopted).context_snapshot!.ancestors[0].goal, 'A newly published parent goal.');
  assert.notEqual(definition(state, child).versions.at(-1)!.content_hash, childVersion.content_hash);
  assert.equal(state.runs.filter(run => run.process_id === parent).length, 0);
});

test('goal editing validates missing parents, unpublished parents, cycles, and field bounds atomically', () => {
  const state = seedState();
  const parent = create(state, 'Parent', 'Parent outcome.');
  const child = create(state, 'Child', 'Child contribution.', parent);
  const unpublished = command(state, 'process.create', { name: 'Unpublished', goal: 'Draft only.', project_id: state.projects[0].id }).result.id;
  for (const change of [
    (draft: ProcessDefinition) => { draft.parent_process_id = draft.id; },
    (draft: ProcessDefinition) => { draft.parent_process_id = 'missing-parent'; },
    (draft: ProcessDefinition) => { draft.parent_process_id = unpublished; },
    (draft: ProcessDefinition) => { draft.goal = 'x'.repeat(4001); },
  ]) {
    const before = structuredClone(state);
    assert.throws(() => edit(state, child, change), error => (error as { code?: string }).code === 'INVALID_CONFIGURATION');
    assert.deepEqual(state, before);
  }
  assert.throws(() => edit(state, parent, draft => { draft.parent_process_id = child; }), /cycle/);
  assert.throws(() => command(state, 'process.create', { name: 'Bad goal', project_id: state.projects[0].id, goal: 123 }), /goal must be text/);
});

test('a task receives the complete pinned goal chain but only its selected dependency inputs', () => {
  const state = seedState();
  const ancestorGoal = 'ANCESTOR-GOAL-' + 'a'.repeat(3500), currentGoal = 'CURRENT-GOAL-' + 'b'.repeat(3500);
  const parent = create(state, 'Business outcome', ancestorGoal);
  const processId = cliExample(state, currentGoal, parent);
  const runId = start(state, processId, 'Preserve this complete run objective.');
  until(state, () => current(state, runId).tasks[0].status === 'queued');
  const first = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.ok(first.prompt.includes(ancestorGoal)); assert.ok(first.prompt.includes(currentGoal));
  const largeDependency = 'SELECTED-DEPENDENCY-' + 'd'.repeat(20000);
  completeCliInvocation(state, cliResult(first, largeDependency));
  current(state, runId).tasks[2].output = 'UNRELATED-SIBLING-HISTORY-MUST-NOT-LEAK';
  until(state, () => current(state, runId).tasks[1].status === 'queued');
  const run = current(state, runId), task = run.tasks[1], attempt = task.attempts[0], invocation = attempt.invocations[0];
  assert.equal(task.input_summary.length, 16000); assert.equal(task.input_truncated, true);
  assert.equal(attempt.context_snapshot!.input_truncated, true);
  assert.equal(attempt.context_snapshot!.process_context.process.goal, currentGoal);
  assert.equal(attempt.context_snapshot!.process_context.run_objective, 'Preserve this complete run objective.');
  assert.equal(invocation.prompt_hash, promptHash(invocation.prompt_snapshot!));
  assert.equal(invocation.prompt_snapshot, renderTaskPrompt(invocation.context_snapshot!));
  const captured = invocation.prompt_snapshot;
  edit(state, parent, draft => { draft.goal = 'Mutable parent draft must not appear.'; }); publish(state, parent);
  edit(state, processId, draft => { draft.goal = 'Mutable child draft must not appear.'; }); publish(state, processId);
  const second = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.equal(second.prompt, captured, 'dispatch uses the prompt captured before the latch');
  assert.ok(second.prompt.includes(ancestorGoal)); assert.ok(second.prompt.includes(currentGoal));
  assert.ok(second.prompt.includes('dependency input was truncated'));
  assert.ok(!second.prompt.includes('UNRELATED-SIBLING-HISTORY-MUST-NOT-LEAK'));
  assert.ok(!second.prompt.includes('Mutable parent draft must not appear.'));
});

test('generated tasks and rework retain process goals while attempts preserve their own feedback', () => {
  const state = seedState();
  const parent = create(state, 'Parent goal', 'Improve decisions with reviewed evidence.');
  const processId = create(state, 'Experiment', 'Test the smallest useful workflow.', parent);
  edit(state, processId, draft => { draft.tasks[0].allow_dynamic_spawn = true; draft.tasks[0].constraints.require_approval = true; draft.constraints.max_dynamic_tasks = 1; }); publish(state, processId);
  const runId = start(state, processId);
  until(state, () => current(state, runId).tasks[0].status === 'waiting_human');
  const firstContext = structuredClone(current(state, runId).tasks[0].attempts[0].context_snapshot!);
  const review = current(state, runId).approvals.find(approval => approval.status === 'pending')!;
  command(state, 'approval.decide', { approval_id: review.id, decision: 'request_changes', comment: 'Provide a more concrete next experiment.' });
  until(state, () => current(state, runId).tasks[0].attempts.length === 2 && current(state, runId).tasks[0].status === 'waiting_human');
  let run = current(state, runId), task = run.tasks[0];
  assert.deepEqual(task.attempts[0].context_snapshot, firstContext);
  assert.equal(task.attempts[0].context_snapshot!.review_feedback, null);
  assert.equal(task.attempts[1].context_snapshot!.review_feedback, 'Provide a more concrete next experiment.');
  assert.equal(task.attempts[1].context_snapshot!.process_context.context_hash, firstContext.process_context.context_hash);
  const nextReview = run.approvals.find(approval => approval.status === 'pending')!;
  command(state, 'approval.decide', { approval_id: nextReview.id, decision: 'approve' });
  until(state, () => current(state, runId).tasks.some(item => item.generated));
  run = current(state, runId); const generated = run.tasks.find(item => item.generated)!;
  assert.equal(generated.delegation_parent_task_run_id, run.tasks[0].id);
  assert.deepEqual(generated.process_context, run.context_snapshot);
  assert.equal(generated.context_snapshot!.process_context.process.goal, 'Test the smallest useful workflow.');
  assert.equal(generated.context_snapshot!.process_context.ancestors[0].goal, 'Improve decisions with reviewed evidence.');
  assert.notEqual(generated.context_snapshot!.task_objective, task.context_snapshot!.task_objective);
});

test('oversized full prompts block before creating an invocation instead of dropping goals', () => {
  const state = seedState(), processId = cliExample(state, 'Keep every inherited goal intact.');
  const agent = structuredClone(state.agents[0]); agent.instructions = '界'.repeat(16000);
  command(state, 'agent.save', { agent });
  edit(state, processId, draft => { draft.tasks[0].instructions = '界'.repeat(16000); }); publish(state, processId);
  const runId = start(state, processId, '界'.repeat(16000));
  until(state, () => current(state, runId).tasks[0].status === 'blocked');
  const task = current(state, runId).tasks[0];
  assert.match(task.blocker!, /128 KiB/);
  assert.equal(task.attempts.length, 0);
  assert.equal(task.context_snapshot!.process_context.process.goal, 'Keep every inherited goal intact.');
  assert.equal(claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli']), null);
  const eventCount = state.events.length;
  for (let i = 0; i < 5; i++) step(state);
  assert.equal(current(state, runId).tasks[0].status, 'blocked');
  assert.equal(state.events.length, eventCount, 'an unchanged oversized prompt does not oscillate through ready');
});

function legacyStable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(legacyStable).join(',') + ']';
  if (value !== null && typeof value === 'object') return '{' + Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => JSON.stringify(key) + ':' + legacyStable(v)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
function legacyApprovalHash(task: TaskRun, phase: 'pre_dispatch' | 'accept_output' | undefined): string {
  const { position: _position, ...spec } = task.spec;
  return createHash('sha256').update(legacyStable({ phase, task_spec_id: task.task_spec_id, spec, input: task.input_summary,
    model_id: task.model_id, max_output_tokens: task.policy_snapshot.max_output_tokens, output: phase === 'accept_output' ? task.output : null })).digest('hex');
}
test('legacy active runs retain their original approval protocol and never acquire mutable goal context', () => {
  const state = seedState(), processId = state.processes[0].id, runId = start(state, processId);
  // Emulate a persisted run created before goal snapshots existed.
  delete current(state, runId).context_snapshot;
  for (const task of current(state, runId).tasks) { delete task.process_context; delete task.context_snapshot; }
  until(state, () => current(state, runId).approvals.some(approval => approval.status === 'pending'));
  const approval = current(state, runId).approvals.find(item => item.status === 'pending')!;
  const task = current(state, runId).tasks.find(item => item.id === approval.task_run_id)!;
  assert.equal(approval.target_hash, legacyApprovalHash(task, approval.phase));
  edit(state, processId, draft => { draft.goal = 'A new goal only for future published runs.'; }); publish(state, processId);
  const view = snapshot(state).runs.find(run => run.id === runId)!;
  assert.equal(view.context_snapshot, undefined);
  assert.ok(view.tasks.every(item => item.context_snapshot === undefined && item.process_context === undefined));
  command(state, 'approval.decide', { approval_id: approval.id, target_hash: approval.target_hash, decision: 'approve' });
  until(state, () => current(state, runId).status === 'succeeded');
  const newRunId = start(state, processId);
  assert.equal(current(state, newRunId).context_snapshot!.process.goal, 'A new goal only for future published runs.');
});

test('legacy published fallback comes from the stored version and empty metadata does not rehash content', () => {
  const state = seedState(), processId = state.processes[0].id;
  const stored = structuredClone(definition(state, processId).versions[0]);
  delete stored.goal; delete stored.parent_process_id; delete stored.goal_ancestry;
  assert.equal(processContentHash(stored), processContentHash({ ...stored, goal: '', parent_process_id: null, goal_ancestry: [] }));
  definition(state, processId).versions[0] = stored;
  definition(state, processId).goal = 'Unpublished draft goal must not leak.';
  const runId = start(state, processId);
  const context = current(state, runId).context_snapshot!;
  assert.equal(context.process.goal, stored.description || stored.name);
  assert.equal(context.process.goal_source, stored.description ? 'description' : 'name');
  assert.equal(context.ancestors.length, 0);
});
