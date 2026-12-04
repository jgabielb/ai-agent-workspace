import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, claimCliInvocation, completeCliInvocation, processContentHash, resolvePolicy, tick, validateProcess } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import type { CliResultRecord, CliRunnerRequest, LocalCommand, ProcessDefinition, ProcessRun, State } from '../src/shared.js';

const clocks = new WeakMap<State, number>();
function command(state: State, type: LocalCommand['type'], payload: Record<string, unknown>) {
  let expected_revision: number | undefined;
  if (type === 'process.save') expected_revision = state.processes.find(process => process.id === (payload.process as ProcessDefinition)?.id)?.revision;
  if (type === 'process.publish') expected_revision = state.processes.find(process => process.id === payload.process_id)?.revision;
  if (type === 'policy.save') expected_revision = state.scopes.find(scope => scope.id === payload.scope_id)?.revision;
  return applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() });
}
function current(state: State, id: string): ProcessRun { return state.runs.find(run => run.id === id)!; }
function step(state: State): void {
  const next = (clocks.get(state) ?? Date.now() + 3600000) + 1000;
  clocks.set(state, next); tick(state, new Date(next));
}
function until(state: State, predicate: () => boolean): void {
  for (let i = 0; i < 120 && !predicate(); i++) step(state);
  assert.ok(predicate(), 'Expected web-capability lifecycle state was reached.');
}
function configure(state: State, web = true): void {
  command(state, 'cli.configure', { enabled: true, prepare_compatible_profiles: true, web_research_enabled: web });
  for (const status of state.cli!.runner_statuses) { status.detected = true; status.authenticated = true; status.web_research_supported = true; }
}
function fixture(web = true, review = false): { state: State; runId: string; processId: string } {
  const state = seedState(); configure(state, true);
  const processId = command(state, 'cli.create_example', { web_research: web }).result.id;
  if (review) {
    const process = structuredClone(state.processes.find(item => item.id === processId)!);
    process.tasks[0].constraints.require_approval = true;
    command(state, 'process.save', { process }); command(state, 'process.publish', { process_id: processId });
  }
  const runId = command(state, 'process.start', { process_id: processId, input: 'Research a small personal AI workspace using verifiable public sources.' }).result.run_id!;
  until(state, () => current(state, runId).tasks[0].attempts.some(attempt => attempt.invocations.some(invocation => invocation.status === 'prepared')));
  return { state, runId, processId };
}
function result(request: CliRunnerRequest, observed = true): CliResultRecord {
  const url = 'https://example.com/research';
  return { id: randomUUID(), invocation_id: request.invocation_id, run_id: request.run_id, task_run_id: request.task_run_id,
    runner_kind: request.runner_kind, dispatch_token: request.dispatch_token, status: 'succeeded', output: 'Observed evidence is discussed in [Research source](' + url + ').',
    requested_model: request.requested_model, reported_model: null, input_tokens: 140, output_tokens: 40, cached_input_tokens: 10,
    cache_write_tokens: null, reasoning_tokens: null, cost_estimate_usd: '0.012', cost_basis: 'cli_reported_estimate', session_id: null,
    recorded_at: new Date().toISOString(), duration_ms: 30, error: null, exit_code: 0, evidence_hash: 'b'.repeat(64), process_closed: true,
    web_research_requested: request.web_research === true,
    web_evidence_status: observed ? 'observed' : 'missing',
    web_activity: observed ? [{ id: 'tool-web-1', tool: 'web_search', status: 'succeeded', query: 'public research', url: null, source_urls: [url], error: null }] : [],
    sources: [{ url, title: 'Research source', provenance: observed ? 'tool_result' : 'model_reported' }] };
}

test('web research is typed, CLI-agent-only, and default false preserves legacy content hashes', () => {
  const state = seedState(), process = structuredClone(state.processes[0]);
  process.tasks[0].web_research = true;
  assert.ok(validateProcess(state, process).some(message => message.includes('actual CLI agent')));
  const original = state.processes[0].versions[0];
  assert.equal(processContentHash(original), processContentHash({ ...original, tasks: original.tasks.map(task => ({ ...task, web_research: false })) }));
  const draft = structuredClone(state.processes[0]);
  (draft.tasks[0] as unknown as { web_research: unknown }).web_research = 'true';
  const before = structuredClone(state);
  assert.throws(() => command(state, 'process.save', { process: draft }), /explicit boolean/);
  assert.deepEqual(state, before);
});

test('research may be published while globally disabled but cannot start without explicit permission', () => {
  const state = seedState(); configure(state, false);
  const processId = command(state, 'cli.create_example', { web_research: true }).result.id;
  assert.equal(state.processes.find(process => process.id === processId)!.versions[0].tasks[0].web_research, true);
  assert.throws(() => command(state, 'process.start', { process_id: processId }), error => (error as { code?: string }).code === 'WEB_RESEARCH_DISABLED');
  assert.equal(state.runs.length, 0);
  command(state, 'cli.configure', { enabled: true, web_research_enabled: true });
  const runId = command(state, 'process.start', { process_id: processId }).result.run_id!;
  until(state, () => current(state, runId).tasks[0].status === 'queued');
  const request = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.equal(request.web_research, true); assert.equal(request.max_turns, 6);
  assert.ok(request.prompt.startsWith('This is an explicitly authorized web-research task'));
  assert.ok(!request.prompt.includes('Write text only; do not use tools'));
  const invocation = current(state, runId).tasks[0].attempts[0].invocations[0];
  assert.equal(invocation.web_research, true);
  assert.equal(invocation.context_snapshot!.web_research, true);
  assert.equal(invocation.prompt_snapshot, request.prompt);
});

test('workspace permission never grants web tools to a text-only task, even when its text asks for internet', () => {
  const state = seedState(); configure(state, true);
  const processId = command(state, 'cli.create_example', { web_research: false }).result.id;
  const process = structuredClone(state.processes.find(item => item.id === processId)!);
  process.tasks[0].instructions = 'Find current information on the internet.';
  command(state, 'process.save', { process }); command(state, 'process.publish', { process_id: processId });
  const runId = command(state, 'process.start', { process_id: processId }).result.run_id!;
  until(state, () => current(state, runId).tasks[0].status === 'queued');
  const first = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.equal(first.run_id, runId);
  assert.equal(first.web_research, false);
  assert.ok(first.prompt.startsWith('This is an explicitly authorized text-only'));
  assert.ok(first.prompt.includes('Find current information on the internet.'));
  assert.equal(first.max_turns, undefined);
});

test('each inherited web action denial blocks research without blocking text-only model work', () => {
  for (const action of ['web.research', 'web.search', 'web.fetch']) {
    const { state, runId, processId } = fixture(true);
    const scope = state.scopes.find(item => item.kind === 'workspace')!;
    command(state, 'policy.save', { scope_id: scope.id, execution_mode: 'cli_test', constraints: { ...scope.cli_constraints!, denied_actions: [action] } });
    assert.equal(claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli']), null);
    step(state);
    assert.equal(current(state, runId).tasks[0].status, 'blocked');
    assert.match(current(state, runId).tasks[0].blocker!, /denied/);
    const process = state.processes.find(item => item.id === processId)!;
    assert.equal(resolvePolicy(state, process, process.tasks[1]).violations.length, 0);
    assert.equal(state.cli_results!.length, 0);
  }
});

test('web revocation cannot be undone for an active run and turn allowances only narrow', () => {
  const { state, runId } = fixture(true);
  command(state, 'cli.configure', { enabled: true, web_research_enabled: true, claude_web_max_turns: 3 });
  command(state, 'cli.configure', { enabled: true, web_research_enabled: true, claude_web_max_turns: 9 });
  const request = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.equal(request.max_turns, 3);
  const second = fixture(true);
  command(second.state, 'cli.configure', { enabled: true, web_research_enabled: false });
  command(second.state, 'cli.configure', { enabled: true, web_research_enabled: true });
  assert.equal(claimCliInvocation(second.state, 'worker', ['claude_cli', 'codex_cli']), null);
  step(second.state);
  assert.equal(current(second.state, second.runId).tasks[0].status, 'blocked');
  assert.match(current(second.state, second.runId).tasks[0].blocker!, /retain permission|retained permission/);
  assert.equal(state.cli_results!.length, 0);
});

test('answer links without verified tool evidence fail the research contract while retaining paid facts', () => {
  const { state, runId } = fixture(true, true);
  const request = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  const completion = result(request, false);
  completeCliInvocation(state, completion);
  until(state, () => current(state, runId).status === 'failed');
  const run = current(state, runId), task = run.tasks[0];
  assert.equal(task.status, 'failed'); assert.match(task.attempts[0].error!, /WEB_RESEARCH_NOT_VERIFIED/);
  assert.equal(run.approvals.length, 0, 'unverified research cannot pass into output acceptance');
  assert.equal(state.cli_results![0].status, 'succeeded', 'actual CLI execution evidence is not rewritten');
  assert.equal(task.attempts[0].invocations[0].status, 'succeeded');
  assert.equal(task.output, completion.output); assert.equal(task.cost_usd, '0.012');
  assert.equal(task.input_tokens, 140); assert.equal(state.ledger.length, 0);
});

test('successful native tool activity and a matching source satisfy research; the next task remains text-only', () => {
  const { state, runId } = fixture(true);
  const first = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  completeCliInvocation(state, result(first, true));
  until(state, () => current(state, runId).tasks[0].status === 'succeeded' && current(state, runId).tasks[1].status === 'queued');
  const second = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.equal(second.runner_kind, 'codex_cli'); assert.equal(second.web_research, false);
  assert.ok(second.prompt.includes('https://example.com/research'));
  assert.ok(second.prompt.startsWith('This is an explicitly authorized text-only'));
  assert.equal(state.cli_results![0].web_evidence_status, 'observed');
});

test('policy cancellation fails a research task instead of turning an all-cancelled run into success', () => {
  const { state, runId } = fixture(true);
  const request = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  command(state, 'cli.configure', { enabled: true, web_research_enabled: false });
  completeCliInvocation(state, { ...result(request, false), status: 'cancelled', error: 'Owned web call stopped after permission revocation.' });
  until(state, () => current(state, runId).status === 'failed');
  const task = current(state, runId).tasks[0];
  assert.equal(task.status, 'failed'); assert.match(task.attempts[0].error!, /WEB_RESEARCH_REVOKED/);
  assert.equal(task.attempts[0].invocations[0].status, 'cancelled');
  assert.equal(state.cli_results![0].status, 'cancelled'); assert.equal(task.cost_usd, '0.012');
});

test('auth and capability blockers are visible and recover on the same unsent invocation', () => {
  const { state, runId } = fixture(true);
  const task = current(state, runId).tasks[0], invocationId = task.attempts[0].invocations[0].id;
  const status = state.cli!.runner_statuses.find(item => item.runner_kind === 'claude_cli')!;
  status.authenticated = false;
  step(state);
  assert.equal(current(state, runId).tasks[0].status, 'blocked');
  assert.equal(current(state, runId).status, 'blocked');
  assert.match(current(state, runId).tasks[0].blocker!, /authentication is unavailable/);
  assert.equal(current(state, runId).tasks[0].attempts[0].invocations[0].status, 'prepared');
  assert.equal(claimCliInvocation(state, 'worker', []), null);
  status.authenticated = true; status.web_research_supported = false;
  step(state); assert.match(current(state, runId).tasks[0].blocker!, /capability is not verified/);
  status.web_research_supported = true;
  step(state);
  assert.equal(current(state, runId).tasks[0].status, 'queued');
  assert.equal(current(state, runId).tasks[0].blocker, null);
  assert.equal(current(state, runId).tasks[0].attempts.length, 1);
  const request = claimCliInvocation(state, 'worker', ['claude_cli', 'codex_cli'])!;
  assert.equal(request.invocation_id, invocationId);
  assert.equal(state.cli_results!.length, 0); assert.equal(state.ledger.length, 0);
});

test('web configuration rejects untyped permissions and invalid Claude turn limits atomically', () => {
  const state = seedState(); configure(state);
  for (const invalid of [{ web_research_enabled: 'true' }, { claude_web_max_turns: 1 }, { claude_web_max_turns: 13 }, { claude_web_max_turns: 2.5 }]) {
    const before = structuredClone(state);
    assert.throws(() => command(state, 'cli.configure', { enabled: true, ...invalid }), error => (error as { code?: string }).code === 'INVALID_CONFIGURATION');
    assert.deepEqual(state, before);
  }
});
