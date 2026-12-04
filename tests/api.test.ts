import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createStore } from '../server/store.js';
import { createApp } from '../server/index.js';
import type { CommandResponse, State } from '../src/shared.js';

test('HTTP command boundary validates input, refuses other origins, and preserves idempotency', async t => {
  const store = await createStore();
  const app = await createApp(store, { worker: false });
  t.after(async () => { await app.close(); await store.close(); });
  const stateResponse = await app.inject({ method: 'GET', url: '/api/local/state' });
  assert.equal(stateResponse.statusCode, 200);
  const state = stateResponse.json<State>();
  const command = {
    type: 'process.start',
    payload: { process_id: state.processes[0].id, input: 'A local HTTP workflow.' },
    idempotency_key: randomUUID(),
  };
  const originRejected = await app.inject({ method: 'POST', url: '/api/local/commands',
    headers: { origin: 'https://unrelated.example' }, payload: command });
  assert.equal(originRejected.statusCode, 403);
  assert.equal((await store.getState()).runs.length, 0);
  const invalid = await app.inject({ method: 'POST', url: '/api/local/commands',
    payload: { ...command, type: 'unrestricted.execute', credential: 'must-not-be-accepted' } });
  assert.equal(invalid.statusCode, 422);
  assert.equal((await store.getState()).runs.length, 0);
  const first = await app.inject({ method: 'POST', url: '/api/local/commands', payload: command });
  assert.equal(first.statusCode, 200);
  const result = first.json<CommandResponse>();
  assert.ok(result.result.run_id);
  const replay = await app.inject({ method: 'POST', url: '/api/local/commands', payload: command });
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json<CommandResponse>().result.run_id, result.result.run_id);
  assert.equal(replay.json<CommandResponse>().result.replayed, true);
  const conflict = await app.inject({ method: 'POST', url: '/api/local/commands',
    payload: { ...command, payload: { ...command.payload, input: 'A different command.' } } });
  assert.equal(conflict.statusCode, 409);
  assert.equal((await store.getState()).runs.length, 1);
  const unsupported = await app.inject({ method: 'GET', url: '/api/v1/workspaces/not-implemented/runs' });
  assert.equal(unsupported.statusCode, 404, 'the local harness must not pretend to implement full-contract routes');
});
