import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createStore, type WorkspaceStore } from '../server/store.js';
import type { LocalCommand } from '../src/shared.js';

function startCommand(processId: string, key: string = randomUUID()): LocalCommand {
  return { type: 'process.start', payload: { process_id: processId, input: 'A persistent research experiment.' }, idempotency_key: key };
}

test('committed idempotency receipt returns one run and rejects a conflicting payload', async t => {
  const store = await createStore();
  t.after(() => store.close());
  const initial = await store.getState();
  const request = startCommand(initial.processes[0].id);
  const first = await store.execute(request);
  const replay = await store.execute(structuredClone(request));
  assert.equal(replay.result.replayed, true);
  assert.equal(replay.result.run_id, first.result.run_id);
  assert.equal(replay.state.runs.length, 1);
  assert.equal(replay.state.revision, first.state.revision);
  assert.deepEqual(replay.state.events, first.state.events);

  await assert.rejects(store.execute({ ...request, payload: { ...request.payload, input: 'Different content with the same key.' } }),
    error => (error as Error & { code?: string; statusCode?: number }).code === 'IDEMPOTENCY_CONFLICT'
      && (error as Error & { statusCode?: number }).statusCode === 409);
  assert.equal((await store.getState()).runs.length, 1);
});

test('failure while committing a command rolls back its run, events, revision, and receipt together', async t => {
  const store = await createStore();
  t.after(() => store.close());
  const before = await store.getState();
  await store.db.exec(`
    CREATE FUNCTION test_reject_command_commit() RETURNS trigger AS $$
    BEGIN
      IF NEW.idempotency_key = 'test-command-must-rollback' THEN
        RAISE EXCEPTION 'Injected command receipt failure after state save';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER test_commit_failure BEFORE INSERT ON local_commands
      FOR EACH ROW EXECUTE FUNCTION test_reject_command_commit();
  `);
  await assert.rejects(store.execute(startCommand(before.processes[0].id, 'test-command-must-rollback')),
    /Injected command receipt failure/);
  const after = await store.getState();
  assert.deepEqual(after, before);
  const receipts = await store.db.query<{ count: number }>('SELECT count(*)::integer AS count FROM local_commands');
  assert.equal(receipts.rows[0].count, 0);
  const facts = await store.db.query<{ count: number }>('SELECT count(*)::integer AS count FROM local_events');
  assert.equal(facts.rows[0].count, 0);
});

test('read snapshots cannot mutate persisted workspace state', async t => {
  const store = await createStore();
  t.after(() => store.close());
  const original = await store.getState();
  const external = await store.getState();
  external.workspace.name = 'Changed outside a transaction';
  external.processes[0].tasks.splice(0);
  external.scopes[0].constraints.allowed_model_ids = [];
  assert.deepEqual(await store.getState(), original);
});

test('audit and monetary facts are append-only in the actual database', async t => {
  const store = await createStore();
  t.after(() => store.close());
  const state = await store.getState();
  await store.execute(startCommand(state.processes[0].id));
  const clock = Date.now() + 3_600_000;
  for (let i = 0; i < 30 && !(await store.getState()).ledger.length; i++) {
    await store.advance(new Date(clock + i * 1_000));
  }
  const committed = await store.getState();
  assert.ok(committed.events.length > 0);
  assert.ok(committed.ledger.length > 0);
  await assert.rejects(store.db.query('UPDATE local_events SET payload=$1 WHERE id=$2',
    [JSON.stringify({ type: 'invented-history' }), committed.events[0].id]), /append-only/);
  await assert.rejects(store.db.query('DELETE FROM local_commands'), /append-only/);
  await assert.rejects(store.db.query('UPDATE local_cost_entries SET amount_usd=999 WHERE id=$1',
    [committed.ledger[0].id]), /append-only/);
  assert.deepEqual((await store.getState()).events, committed.events);
  assert.deepEqual((await store.getState()).ledger, committed.ledger);
});

test('disk-backed PostgreSQL state and idempotency survive closing and reopening the store', async () => {
  const testRoot = resolve(fileURLToPath(new URL('../.test-data/', import.meta.url)));
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(resolve(testRoot, 'pglite-'));
  let store: WorkspaceStore | undefined;
  try {
    store = await createStore(directory);
    const initial = await store.getState();
    const request = startCommand(initial.processes[0].id);
    const committed = await store.execute(request);
    const clock = Date.now() + 3_600_000;
    for (let i = 0; i < 30 && !(await store.getState()).ledger.length; i++) {
      await store.advance(new Date(clock + i * 1_000));
    }
    const persisted = await store.getState();
    assert.ok(persisted.ledger.length > 0, 'restart covers financial facts as well as aggregate state');
    await store.close();
    store = undefined;
    store = await createStore(directory);
    const restored = await store.getState();
    assert.deepEqual(restored, persisted);
    const replay = await store.execute(request);
    assert.equal(replay.result.replayed, true);
    assert.equal(replay.result.run_id, committed.result.run_id);
    assert.equal(replay.state.runs.length, 1);
    assert.equal(replay.state.revision, persisted.revision);
  } finally {
    if (store) await store.close();
    const checkedDirectory = resolve(directory);
    assert.ok(checkedDirectory.startsWith(testRoot + sep), 'cleanup must stay inside the dedicated test-data directory');
    await rm(checkedDirectory, { recursive: true, force: true });
  }
});
