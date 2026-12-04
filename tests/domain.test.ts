import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Decimal from 'decimal.js';
import { applyCommand, resolvePolicy, tick, validateProcess } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import type { LocalCommand, ProcessDefinition, ProcessRun, State } from '../src/shared.js';

const clocks = new WeakMap<State, number>();

function command(state: State, type: LocalCommand['type'], payload: Record<string, unknown>) {
  let expected_revision: number | undefined;
  if (type === 'process.save') expected_revision = state.processes.find(process => process.id === (payload.process as ProcessDefinition)?.id)?.revision;
  if (type === 'process.publish') expected_revision = state.processes.find(process => process.id === payload.process_id)?.revision;
  if (type === 'process.layout') expected_revision = state.processes.find(process => process.id === payload.process_id)?.layout_revision ?? 1;
  if (type === 'agent.save') expected_revision = state.agents.find(agent => agent.id === (payload.agent as { id?: string })?.id)?.revision;
  if (type === 'policy.save') expected_revision = state.scopes.find(scope => scope.id === payload.scope_id)?.revision;
  return applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() });
}

function publishDraft(state: State, edit: (process: ProcessDefinition) => void): ProcessDefinition {
  const draft = structuredClone(state.processes[0]);
  edit(draft);
  command(state, 'process.save', { process: draft });
  command(state, 'process.publish', { process_id: draft.id });
  return state.processes.find(process => process.id === draft.id)!;
}

function start(state: State): ProcessRun {
  const response = command(state, 'process.start', {
    process_id: state.processes[0].id,
    input: 'Evaluate a personal workspace for coordinating agents and human reviewers.',
  });
  assert.ok(response.result.run_id, 'starting a process returns its run identity');
  return state.runs.find(run => run.id === response.result.run_id)!;
}

function step(state: State): void {
  const next = (clocks.get(state) ?? Date.now() + 3_600_000) + 1_000;
  clocks.set(state, next);
  tick(state, new Date(next));
}

function until(state: State, predicate: () => boolean, label: string, limit = 120): void {
  for (let i = 0; i < limit && !predicate(); i++) step(state);
  assert.ok(predicate(), `${label}; actual ${JSON.stringify(state.runs.map(run => ({
    status: run.status, tasks: run.tasks.map(task => ({ status: task.status, blocker: task.blocker })),
  })))}`);
}

function errorCode(error: unknown): string | undefined {
  return (error as Error & { code?: string })?.code;
}

test('inherited permissions intersect, ceilings narrow, and action denials accumulate', () => {
  const state = seedState();
  const process = state.processes[0];
  const task = process.tasks[0];
  state.scopes[0].constraints.allowed_model_ids = ['sim-economy', 'sim-balanced'];
  state.scopes[0].constraints.denied_actions = ['integration.execute'];
  state.scopes[2].constraints.allowed_model_ids = ['sim-balanced', 'sim-reasoning'];
  state.scopes[2].constraints.max_output_tokens = 500;
  state.scopes[2].constraints.denied_actions = ['task.spawn'];
  state.agents[0].constraints.allowed_model_ids = ['sim-balanced'];
  task.model_id = 'sim-balanced';
  task.constraints.max_output_tokens = 200;

  const effective = resolvePolicy(state, process, task);
  assert.deepEqual(effective.allowed_model_ids, ['sim-balanced']);
  assert.equal(effective.max_output_tokens, 200);
  assert.ok(effective.denied_actions.includes('integration.execute'));
  assert.ok(effective.denied_actions.includes('task.spawn'));
  assert.ok(effective.provenance.length > 0, 'the resolved policy retains source explanations');

  state.scopes[0].constraints.denied_actions.push('model.invoke');
  assert.ok(resolvePolicy(state, process, task).violations.length > 0,
    'an allowed route does not override a mandatory action denial');
});

test('publication rejects an explicit output request above its inherited limit and a dependency cycle', () => {
  const state = seedState();
  const invalid = structuredClone(state.processes[0]);
  invalid.tasks[0].constraints.max_output_tokens = 2_000;
  assert.ok(validateProcess(state, invalid).length > 0);
  assert.throws(() => {
    command(state, 'process.save', { process: invalid });
    command(state, 'process.publish', { process_id: invalid.id });
  }, error => errorCode(error) === 'INVALID_CONFIGURATION');
  assert.equal(state.processes[0].versions.length, 1,
    'invalid configuration does not create a published executable version');

  const cycle = structuredClone(seedState().processes[0]);
  cycle.edges.push({ id: 'bad-cycle', source: cycle.tasks[2].id, target: cycle.tasks[0].id });
  assert.ok(validateProcess(seedState(), cycle).length > 0,
    'an accidental dependency cycle is not an executable process');
});

test('editing a draft and reusable agent preserves published content and the started version', () => {
  const state = seedState();
  const published = publishDraft(state, process => { process.name = 'Published research workflow'; });
  const pinnedVersion = structuredClone(published.versions.find(version => version.version === published.published_version)!);
  const draft = structuredClone(published);
  draft.name = 'Unpublished new workflow name';
  draft.tasks[0].instructions = 'This instruction exists only in the new draft.';
  command(state, 'process.save', { process: draft });
  const agent = structuredClone(state.agents[0]);
  agent.instructions = 'This changed instruction must not rewrite the published snapshot.';
  command(state, 'agent.save', { agent });

  const persistedVersion = state.processes[0].versions.find(version => version.version === pinnedVersion.version)!;
  assert.deepEqual(persistedVersion, pinnedVersion);
  const run = start(state);
  assert.equal(run.process_version, pinnedVersion.version);
  assert.equal(run.name, pinnedVersion.name);
  assert.equal(run.tasks[0].spec.instructions, pinnedVersion.tasks[0].instructions);
  assert.deepEqual(run.tasks[0].spec.agent_snapshot, pinnedVersion.tasks[0].agent_snapshot);
});

test('human review gates dispatch, validates the exact target, and is consumed once', () => {
  const state = seedState();
  let run = start(state);
  until(state, () => run.approvals.some(approval => approval.status === 'pending'), 'human approval must be requested');
  let approval = run.approvals.find(item => item.status === 'pending')!;
  let protectedTask = run.tasks.find(task => task.id === approval.task_run_id)!;
  assert.equal(protectedTask.status, 'waiting_human');
  assert.equal(new Decimal(protectedTask.reserved_usd).toString(), '0',
    'waiting for approval does not reserve future spending');
  assert.ok(protectedTask.attempts.flatMap(attempt => attempt.invocations).every(invocation => invocation.status === 'prepared'),
    'the external finalization action has not crossed its approval gate');
  assert.equal(state.ledger.filter(entry => entry.task_run_id === protectedTask.id).length, 0,
    'the protected action cannot generate a charge before approval');

  assert.throws(() => command(state, 'approval.decide', {
    approval_id: approval.id, decision: 'approve', target_hash: 'different-artifact-hash',
  }), error => errorCode(error) === 'APPROVAL_TARGET_CHANGED');
  assert.equal(approval.status, 'pending');
  command(state, 'approval.decide', {
    approval_id: approval.id, decision: 'approve', target_hash: approval.target_hash,
  });
  run = state.runs.find(item => item.id === run.id)!;
  approval = run.approvals.find(item => item.id === approval.id)!;
  protectedTask = run.tasks.find(item => item.id === protectedTask.id)!;
  until(state, () => run.status === 'succeeded', 'approved workflow should complete');
  assert.equal(approval.consumed, true);
  const count = protectedTask.attempts.flatMap(attempt => attempt.invocations).length;
  assert.throws(() => command(state, 'approval.decide', {
    approval_id: approval.id, decision: 'approve', target_hash: approval.target_hash,
  }));
  for (let i = 0; i < 5; i++) step(state);
  assert.equal(protectedTask.attempts.flatMap(attempt => attempt.invocations).length, count,
    'repeating a decision never duplicates its protected action');
});

test('changing bound review evidence invalidates the pending approval', () => {
  const state = seedState();
  const run = start(state);
  until(state, () => run.approvals.some(approval => approval.status === 'pending'), 'human review must be reached');
  const approval = run.approvals.find(item => item.status === 'pending')!;
  const task = run.tasks.find(item => item.id === approval.task_run_id)!;
  task.input_summary += '\nA changed business input after the review request.';
  assert.throws(() => command(state, 'approval.decide', {
    approval_id: approval.id, decision: 'approve', target_hash: approval.target_hash,
  }), error => errorCode(error) === 'APPROVAL_TARGET_CHANGED');
  assert.notEqual(run.status, 'succeeded');
});

test('parallel ready tasks share a single budget instead of copying its allowance', () => {
  const state = seedState();
  const model = state.models.find(item => item.id === 'sim-economy')!;
  model.input_per_million_usd = '0';
  model.cached_input_per_million_usd = '0';
  model.output_per_million_usd = '1';
  publishDraft(state, process => {
    const first = structuredClone(process.tasks[0]);
    first.constraints.max_output_tokens = 100;
    const second = structuredClone(first);
    second.id = 'parallel-second';
    second.name = 'Independent parallel analysis';
    process.tasks = [first, second];
    process.edges = [];
    process.constraints.budget_usd = '0.00015';
  });
  const run = start(state);
  until(state, () => run.tasks.some(task => new Decimal(task.reserved_usd).gt(0)), 'one task acquires a reservation');
  const held = run.tasks.filter(task => new Decimal(task.reserved_usd).gt(0));
  assert.equal(held.length, 1, 'two $0.0001 bounds cannot both fit a $0.00015 pool');
  assert.ok(run.tasks.some(task => task.status === 'blocked'));
  assert.ok(new Decimal(run.cost_usd).plus(run.reserved_usd).lte(run.budget_usd));
});

test('generated tasks remain peer work, retain delegated limits, and stop at the configured bound', () => {
  const state = seedState();
  publishDraft(state, process => {
    process.constraints.max_dynamic_tasks = 1;
    process.tasks[0].allow_dynamic_spawn = true;
    process.tasks[1].allow_dynamic_spawn = true;
    process.edges = [
      { id: 'fork-a', source: process.tasks[0].id, target: process.tasks[2].id },
      { id: 'fork-b', source: process.tasks[1].id, target: process.tasks[2].id },
    ];
  });
  let run = start(state);
  until(state, () => run.tasks.filter(task => task.started_at !== null).length >= 2, 'parallel parents must start');
  const [first, second] = run.tasks;
  command(state, 'run.add_verification', { run_id: run.id, task_run_id: first.id });
  run = state.runs.find(item => item.id === run.id)!;
  const generated = run.tasks.filter(task => task.generated);
  assert.equal(generated.length, 1);
  assert.equal(generated[0].delegation_parent_task_run_id, first.id);
  assert.ok(generated[0].policy_snapshot.max_output_tokens <= first.policy_snapshot.max_output_tokens);
  assert.ok(generated[0].policy_snapshot.allowed_model_ids.every(id => first.policy_snapshot.allowed_model_ids.includes(id)));
  assert.ok(run.graph_revision > 0);
  assert.throws(() => command(state, 'run.add_verification', { run_id: run.id, task_run_id: second.id }));
  assert.equal(run.tasks.filter(task => task.generated).length, 1);
  assert.equal(run.tasks.length, 4, 'spawned work is directly in the process population');
});

test('simulation charges cached inputs once and cancellation cannot duplicate a charge', () => {
  const state = seedState();
  let run = start(state);
  until(state, () => state.ledger.length > 0, 'a simulated call must produce an attributed cost');
  command(state, 'run.cancel', { run_id: run.id });
  run = state.runs.find(item => item.id === run.id)!;
  until(state, () => run.status === 'cancelled', 'cancelled work must settle');
  for (let i = 0; i < 10; i++) step(state);

  assert.equal(new Set(state.ledger.map(entry => entry.invocation_id)).size, state.ledger.length);
  assert.ok(state.ledger.some(entry => entry.cached_input_tokens > 0),
    'the synthetic fixture must exercise cached-input pricing');
  let total = new Decimal(0);
  for (const entry of state.ledger.filter(item => item.run_id === run.id)) {
    assert.equal(entry.basis, 'simulated');
    assert.ok(entry.cached_input_tokens <= entry.input_tokens);
    const model = state.models.find(item => item.id === entry.model_id);
    const expected = model ? new Decimal(entry.input_tokens - entry.cached_input_tokens)
      .times(model.input_per_million_usd!)
      .plus(new Decimal(entry.cached_input_tokens).times(model.cached_input_per_million_usd!))
      .plus(new Decimal(entry.output_tokens).times(model.output_per_million_usd!)).div(1_000_000) : new Decimal(0);
    assert.equal(new Decimal(entry.amount_usd).toString(), expected.toString());
    total = total.plus(entry.amount_usd);
  }
  assert.equal(new Decimal(run.cost_usd).toString(), total.toString());
  assert.equal(new Decimal(run.reserved_usd).toString(), '0');
});

test('a shared scope budget tightened and restored before a tick stays restrictive for its active run', () => {
  const state = seedState();
  const runId = start(state).id;
  const scopeId = state.scopes[0].id;
  const original = structuredClone(state.scopes[0].constraints);
  command(state, 'policy.save', { scope_id: scopeId, constraints: { ...original, budget_usd: '0.00001' } });
  command(state, 'policy.save', { scope_id: scopeId, constraints: original });
  const run = state.runs.find(item => item.id === runId)!;
  until(state, () => run.tasks.some(task => task.status === 'blocked' && /budget/i.test(task.blocker ?? '')),
    'the retained shared-pool ceiling must block actual spending');
  for (let i = 0; i < 6; i++) step(state);
  assert.equal(state.ledger.length, 0, 'restoring the configuration must not restore active-run spending authority');
  assert.ok(run.tasks.some(task => task.status === 'blocked' && /budget/i.test(task.blocker ?? '')));
  assert.equal(run.tasks.flatMap(task => task.attempts.flatMap(attempt => attempt.invocations)).length, 0);
  assert.equal(new Decimal(run.reserved_usd).toString(), '0');
  assert.equal(state.scopes[0].constraints.budget_usd, '25', 'the current scope default has in fact been restored');
});

test('a route revoked and restored before a tick remains unavailable to the active envelope', () => {
  const state = seedState();
  const runId = start(state).id;
  const scopeId = state.scopes[0].id;
  const original = structuredClone(state.scopes[0].constraints);
  const pinnedModel = state.runs[0].tasks[0].model_id!;
  command(state, 'policy.save', {
    scope_id: scopeId,
    constraints: { ...original, allowed_model_ids: original.allowed_model_ids!.filter(id => id !== pinnedModel) },
  });
  command(state, 'policy.save', { scope_id: scopeId, constraints: original });
  const run = state.runs.find(item => item.id === runId)!;
  until(state, () => run.tasks[0].status === 'blocked', 'the revoked pinned route must not dispatch');
  for (let i = 0; i < 6; i++) step(state);
  assert.equal(state.ledger.length, 0);
  assert.equal(run.tasks[0].attempts.flatMap(attempt => attempt.invocations).length, 0);
  assert.ok(!run.tasks[0].policy_snapshot.allowed_model_ids.includes(pinnedModel));
  assert.ok(state.scopes[0].constraints.allowed_model_ids!.includes(pinnedModel),
    'the block comes from retained run restrictions, not an unrestored scope preference');
});

test('canvas geometry has its own revision and does not change executable content or publication hashes', () => {
  const state = seedState();
  const published = publishDraft(state, () => undefined);
  const processId = published.id;
  const before = structuredClone(published);
  const positions = Object.fromEntries(before.tasks.map((task, index) => [task.id, { x: task.position.x + 83, y: task.position.y + 17 + index }]));
  command(state, 'process.layout', { process_id: processId, positions });
  const moved = state.processes.find(item => item.id === processId)!;
  assert.equal(moved.revision, before.revision);
  assert.equal(moved.layout_revision, (before.layout_revision ?? 1) + 1);
  assert.equal(moved.versions.length, before.versions.length);
  assert.deepEqual(moved.versions, before.versions, 'layout cannot mutate an earlier executable version');
  assert.deepEqual(moved.tasks.map(task => task.position), Object.values(positions));
  assert.deepEqual(moved.tasks.map(({ position: _position, ...logical }) => logical),
    before.tasks.map(({ position: _position, ...logical }) => logical));
  command(state, 'process.publish', { process_id: processId });
  const republished = state.processes.find(item => item.id === processId)!;
  assert.equal(republished.versions.at(-1)!.content_hash, before.versions.at(-1)!.content_hash,
    'geometry and publication numbering do not change the semantic configuration hash');
});

test('a prepared invocation keeps its original pricing when the model catalog changes', () => {
  const state = seedState();
  publishDraft(state, process => { process.tasks = [process.tasks[0]]; process.edges = []; });
  const run = start(state);
  const model = state.models.find(item => item.id === run.tasks[0].model_id)!;
  const originalRates = structuredClone(model);
  until(state, () => run.tasks[0].attempts.some(attempt => attempt.invocations.some(invocation => invocation.status === 'prepared')),
    'pricing is pinned when the request is prepared');
  const preparedId = run.tasks[0].attempts.flatMap(attempt => attempt.invocations).find(invocation => invocation.status === 'prepared')!.id;
  model.input_per_million_usd = '100';
  model.cached_input_per_million_usd = '20';
  model.output_per_million_usd = '800';
  until(state, () => run.status === 'succeeded', 'the already prepared request completes with its admitted pricing');
  const entries = state.ledger.filter(entry => entry.invocation_id === preparedId);
  assert.equal(entries.length, 1);
  const entry = entries[0];
  const expected = new Decimal(entry.input_tokens - entry.cached_input_tokens).times(originalRates.input_per_million_usd!)
    .plus(new Decimal(entry.cached_input_tokens).times(originalRates.cached_input_per_million_usd!))
    .plus(new Decimal(entry.output_tokens).times(originalRates.output_per_million_usd!)).div(1_000_000);
  const incorrectlyRepriced = new Decimal(entry.input_tokens - entry.cached_input_tokens).times(model.input_per_million_usd)
    .plus(new Decimal(entry.cached_input_tokens).times(model.cached_input_per_million_usd))
    .plus(new Decimal(entry.output_tokens).times(model.output_per_million_usd)).div(1_000_000);
  assert.equal(new Decimal(entry.amount_usd).toString(), expected.toString());
  assert.ok(!expected.eq(incorrectlyRepriced));
});

test('typed constraint parsing rejects numeric money and unsupported hard rules without committing either change', () => {
  const state = seedState();
  const original = structuredClone(state);
  const scope = state.scopes[0];
  assert.throws(() => command(state, 'policy.save', {
    scope_id: scope.id, constraints: { ...scope.constraints, budget_usd: 25 },
  }), error => errorCode(error) === 'INVALID_CONFIGURATION');
  assert.deepEqual(state, original, 'invalid monetary representation must not commit a policy revision');
  assert.throws(() => command(state, 'policy.save', {
    scope_id: scope.id, constraints: { ...scope.constraints, require_verified_network_destination: true },
  }), error => errorCode(error) === 'INVALID_CONFIGURATION');
  assert.deepEqual(state, original, 'an unimplemented mandatory rule must not be silently dropped');
});

test('a parent whose model authority was revoked cannot materialize a generated task', () => {
  const state = seedState();
  publishDraft(state, process => { process.tasks[0].allow_dynamic_spawn = true; });
  const runId = start(state).id;
  until(state, () => state.runs.find(run => run.id === runId)!.tasks[0].started_at !== null,
    'the delegating task must first have started');
  const before = state.runs.find(run => run.id === runId)!;
  const parentId = before.tasks[0].id;
  const pinnedModel = before.tasks[0].model_id!;
  const scope = state.scopes[0];
  command(state, 'policy.save', {
    scope_id: scope.id,
    constraints: { ...scope.constraints, allowed_model_ids: scope.constraints.allowed_model_ids!.filter(id => id !== pinnedModel) },
  });
  const guardedRun = state.runs.find(run => run.id === runId)!;
  const graphRevision = guardedRun.graph_revision;
  const taskCount = guardedRun.tasks.length;
  assert.throws(() => command(state, 'run.add_verification', { run_id: runId, task_run_id: parentId }),
    error => errorCode(error) === 'POLICY_DENIED');
  const after = state.runs.find(run => run.id === runId)!;
  assert.equal(after.graph_revision, graphRevision);
  assert.equal(after.tasks.length, taskCount);
  assert.equal(after.tasks.filter(task => task.generated).length, 0);
});

test('approval requirements come from visible constraints and a child cannot remove an inherited gate', () => {
  const state = seedState();
  const process = state.processes[0];
  const integration = process.tasks.find(task => task.kind === 'integration')!;
  integration.constraints.require_approval = false;
  state.scopes[0].constraints.require_approval = true;
  assert.equal(resolvePolicy(state, process, integration).require_approval, true);
  state.scopes[0].constraints.require_approval = false;
  assert.equal(resolvePolicy(state, process, integration).require_approval, false,
    'the simulator must not inject an invisible, unconfigurable approval policy');
  publishDraft(state, draft => { draft.tasks.find(task => task.kind === 'integration')!.constraints.require_approval = false; });
  const run = start(state);
  until(state, () => run.status === 'succeeded', 'a process with no configured approval obligation completes without a fabricated gate');
  assert.equal(run.approvals.length, 0);
});
