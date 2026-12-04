import assert from 'node:assert/strict';
import test from 'node:test';
import { seedState } from '../server/seed.js';
import { applyCommand } from '../server/engine.js';
import { randomUUID } from 'node:crypto';
import { cliCostCoverage } from '../src/finance-coverage.js';
import type { CliResultRecord, Invocation } from '../src/shared.js';

test('CLI cost coverage includes dispatched calls without a result', () => {
  const state = seedState();
  const runId = applyCommand(state, { type: 'process.start', payload: { process_id: state.processes[0].id, input: 'Test' }, idempotency_key: randomUUID() }).result.id;
  const run = state.runs.find(item => item.id === runId)!;
  const call = { id: 'known', runner_kind: 'codex_cli', dispatch_token: 'token', status: 'succeeded' } as Invocation;
  run.tasks[0].attempts = [{ id: 'attempt', number: 1, status: 'succeeded', started_at: '', ended_at: null, error: null, invocations: [call, { ...call, id: 'unreported' }, { ...call, id: 'unsent', dispatch_token: undefined }] }];
  const result = { invocation_id: 'known', cost_estimate_usd: '0.25' } as CliResultRecord;
  assert.deepEqual(cliCostCoverage([run], [result]), { dispatched: 2, reported: 1, missing: 1, knownTotal: 0.25 });
  assert.deepEqual(cliCostCoverage([run], []), { dispatched: 2, reported: 0, missing: 2, knownTotal: null });
});
