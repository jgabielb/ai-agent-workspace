import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createStore, type WorkspaceStore } from '../server/store.js';
import { createCliCoordinator, type CliRunners } from '../server/cli-coordinator.js';
import type { CliResultRecord, CliRunnerRequest, CliRunnerStatus, LocalCommand } from '../src/shared.js';

const statuses: CliRunnerStatus[] = (['claude_cli', 'codex_cli'] as const).map(runner_kind => ({
  runner_kind, name: runner_kind, detected: true, authenticated: true, version: '1.0.0',
  message: 'Test fixture', checked_at: '2026-11-12T12:00:00.000Z',
}));
const command = (type: LocalCommand['type'], payload: Record<string, unknown>): LocalCommand => ({ type, payload, idempotency_key: randomUUID() });

async function ready(store: WorkspaceStore) {
  await store.execute(command('cli.configure', { enabled: true, prepare_compatible_profiles: true }));
  await store.execute(command('cli.create_example', {}));
  await store.updateCliStatuses(statuses);
  const process = (await store.getState()).processes.find(p => p.execution_mode === 'cli_test')!;
  assert.ok(process);
  const started = await store.execute(command('process.start', { process_id: process.id, input: 'Assess a small personal task organizer in two sentences.' }));
  const runId = started.result.run_id!;
  for (let i = 0; i < 20; i++) {
    await store.advance(new Date(Date.now() + i * 1_000));
    const run = (await store.getState()).runs.find(r => r.id === runId)!;
    if (run.tasks.some(t => t.attempts.some(a => a.invocations.some(v => v.status === 'prepared')))) return runId;
  }
  assert.fail('A compatible CLI example must prepare an invocation without launching it.');
}

function result(request: CliRunnerRequest): CliResultRecord {
  return { id: randomUUID(), invocation_id: request.invocation_id, run_id: request.run_id,
    task_run_id: request.task_run_id, runner_kind: request.runner_kind, dispatch_token: request.dispatch_token,
    status: 'succeeded', output: 'A real adapter fixture response.', requested_model: request.requested_model,
    reported_model: null, input_tokens: 100, output_tokens: 20, cached_input_tokens: null,
    cache_write_tokens: null, reasoning_tokens: null, cost_estimate_usd: null, cost_basis: 'unavailable',
    session_id: null, recorded_at: new Date().toISOString(), duration_ms: 50, error: null, exit_code: 0,
    evidence_hash: 'a'.repeat(64) };
}

test('configured concurrent CLI calls claim and persist distinct results without relaunch', async t => {
  const store = await createStore();
  const requests: CliRunnerRequest[] = []; const release: (() => void)[] = [];
  const coordinator = createCliCoordinator(store, { probe: async () => statuses, run: async request => {
    requests.push(request);
    await new Promise<void>(resolve => release.push(resolve));
    return result(request);
  } });
  t.after(async () => { for (const resolve of release) resolve(); await coordinator.close(); await store.close(); });
  await coordinator.initialize();
  await ready(store); await ready(store);
  await store.execute(command('cli.configure', { enabled: true, max_concurrent_calls: 2 }));
  await coordinator.pump();
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].invocation_id, requests[1].invocation_id);
  await coordinator.pump(); assert.equal(requests.length, 2);
  for (const resolve of release) resolve();
  await coordinator.close();
  const state = await store.getState();
  assert.equal(state.cli_results?.length, 2);
  assert.equal(new Set(state.cli_results?.map(item => item.invocation_id)).size, 2);
});

test('CLI dispatch latch commits before process I/O and unknown cost stays outside synthetic accounting', async t => {
  const store = await createStore();
  let observed = false;
  const runners: CliRunners = { probe: async () => statuses, run: async request => {
    // This database read would deadlock if process I/O ran inside the claim transaction.
    const state = await store.getState();
    const invocation = state.runs.flatMap(r => r.tasks).flatMap(t => t.attempts).flatMap(a => a.invocations).find(i => i.id === request.invocation_id)!;
    assert.ok(['dispatching', 'running'].includes(invocation.status));
    assert.equal(invocation.dispatch_token, request.dispatch_token);
    observed = true;
    return result(request);
  } };
  const coordinator = createCliCoordinator(store, runners);
  t.after(async () => { await coordinator.close(); await store.close(); });
  await coordinator.initialize();
  const runId = await ready(store);
  await coordinator.pump();
  // close waits for in-flight completion; this fixture has no external process.
  await coordinator.close();
  const state = await store.getState();
  assert.equal(observed, true);
  assert.equal(state.cli_results!.length, 1);
  assert.equal(state.cli_results![0].cost_estimate_usd, null);
  assert.equal(state.cli_results![0].reported_model, null);
  assert.equal(state.ledger.length, 0);
  const run = state.runs.find(r => r.id === runId)!;
  assert.equal(run.tasks.reduce((n, t) => n + t.input_tokens, 0), 100);
  assert.ok((run.unknown_cost_invocations ?? 0) > 0);
});

test('a failed CLI claim transaction cannot start a process', async t => {
  const store = await createStore();
  let launched = 0;
  const coordinator = createCliCoordinator(store, { probe: async () => statuses, run: async request => { launched++; return result(request); } });
  t.after(async () => { await coordinator.close(); await store.close(); });
  await coordinator.initialize();
  await ready(store);
  const before = await store.getState();
  await store.db.exec(`
    CREATE FUNCTION reject_cli_claim() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'Injected durable claim failure'; END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER reject_claim BEFORE UPDATE ON local_workspace FOR EACH ROW EXECUTE FUNCTION reject_cli_claim();
  `);
  await assert.rejects(coordinator.pump(), /Injected durable claim failure/);
  assert.equal(launched, 0);
  assert.deepEqual(await store.getState(), before);
});

test('a transient result commit failure retries the same captured evidence without another CLI call', async t => {
  const store = await createStore();
  const realComplete = store.completeCli.bind(store);
  let commitAttempts = 0, launched = 0;
  store.completeCli = async (...args) => {
    commitAttempts++;
    if (commitAttempts === 1) throw new Error('Injected temporary result commit failure');
    return realComplete(...args);
  };
  let captured!: () => void;
  const capturedPromise = new Promise<void>(resolve => { captured = resolve; });
  const coordinator = createCliCoordinator(store, { probe: async () => statuses, run: async request => {
    launched++; captured(); return result(request);
  } });
  t.after(async () => { await coordinator.close(); await store.close(); });
  await coordinator.initialize();
  await ready(store);
  await coordinator.pump();
  await capturedPromise;
  // Let the first commit attempt finish, then explicitly pump its retained result.
  for (let i = 0; i < 20 && commitAttempts === 0; i++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(commitAttempts, 1);
  assert.equal(coordinator.pendingResultCount(), 1);
  await coordinator.pump();
  assert.equal(commitAttempts, 2);
  assert.equal(coordinator.pendingResultCount(), 0);
  assert.equal(launched, 1);
  assert.equal((await store.getState()).cli_results!.length, 1);
});

test('CLI completion is idempotent, conflicts are rejected, and result facts are append-only', async t => {
  const store = await createStore();
  t.after(() => store.close());
  await ready(store);
  const request = await store.claimCli('worker-a', ['claude_cli', 'codex_cli']);
  assert.ok(request);
  const completion = result(request);
  assert.equal(await store.completeCli(completion), true);
  const committed = await store.getState();
  assert.equal(await store.completeCli(structuredClone(completion)), false);
  assert.deepEqual(await store.getState(), committed);
  await assert.rejects(store.completeCli({ ...completion, evidence_hash: 'b'.repeat(64) }));
  await assert.rejects(store.db.query('UPDATE local_cli_results SET cost_estimate_usd=999 WHERE id=$1', [completion.id]), /append-only/);
  await assert.rejects(store.db.query('DELETE FROM local_cli_results WHERE id=$1', [completion.id]), /append-only/);
  assert.deepEqual((await store.getState()).cli_results, committed.cli_results);
});

test('a new worker reconciles an orphaned CLI dispatch instead of invoking it again', async t => {
  const store = await createStore();
  t.after(() => store.close());
  const runId = await ready(store);
  const claimed = await store.claimCli('old-worker', ['claude_cli', 'codex_cli']);
  assert.ok(claimed);
  assert.equal(await store.claimCli('old-worker', ['claude_cli', 'codex_cli']), null);
  assert.equal(await store.recoverCli('new-worker'), true);
  const state = await store.getState();
  const run = state.runs.find(r => r.id === runId)!;
  assert.equal(run.status, 'reconciling');
  assert.equal(run.tasks.flatMap(t => t.attempts).flatMap(a => a.invocations).find(i => i.id === claimed.invocation_id)!.status, 'reconciling');
  assert.equal(await store.claimCli('new-worker', ['claude_cli', 'codex_cli']), null);
  assert.equal(state.cli_results!.length, 0);
  assert.equal(state.ledger.length, 0);
});
