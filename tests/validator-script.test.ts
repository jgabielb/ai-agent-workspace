import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyCommand, tick } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import { evaluateValidatorScript } from '../src/validator-script.js';
import type { LocalCommand, State } from '../src/shared.js';

const send = (state: State, type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => applyCommand(state, { type, payload, expected_revision, idempotency_key: randomUUID() }).result.id;
const script = (verdict: 'reject' | 'request_changes' | 'insufficient_evidence') => ({ id: 'review', version: '1.0.0', name: 'Review', checks: [{ when: 'not_contains', text: 'Revision responding', verdict, reason: 'Add evidence.' }], otherwise: { verdict: 'accept', reason: 'Evidence is present.' } });

test('a pinned validator requests rework and gates successors until a new attempt passes', () => {
  const state = seedState(); const validator = script('request_changes');
  send(state, 'validator.import', { script: validator });
  assert.throws(() => send(state, 'validator.import', { script: { ...validator, name: 'changed' } }), /different content/);
  const draft = structuredClone(state.processes[0]); draft.acceptance_rule = { type: 'script', version: 1, script_id: validator.id, script_version: validator.version };
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Test' });
  state.validator_scripts![0].checks[0].reason = 'Changed catalog';
  let now = Date.now() + 1000;
  for (let i = 0; i < 100 && state.runs.find(item => item.id === runId)!.tasks[0].status !== 'succeeded'; i++) tick(state, new Date(now += 1000));
  const run = state.runs.find(item => item.id === runId)!; const task = run.tasks[0];
  assert.equal(task.status, 'succeeded'); assert.equal(task.attempts.length, 2);
  assert.deepEqual(task.validations?.map(item => item.verdict), ['request_changes', 'accept']);
  assert.equal(task.validations?.[0].reason, 'Add evidence.');
  assert.notEqual(task.validations?.[0].target_hash, task.validations?.[1].target_hash);
});

for (const verdict of ['reject', 'insufficient_evidence'] as const) test(`validator ${verdict} does not release dependent work`, () => {
  const state = seedState(); const validator = script(verdict);
  send(state, 'validator.import', { script: validator });
  const draft = structuredClone(state.processes[0]); draft.acceptance_rule = { type: 'script', version: 1, script_id: validator.id, script_version: validator.version };
  send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: draft.id });
  const runId = send(state, 'process.start', { process_id: draft.id, input: 'Test' });
  let now = Date.now() + 1000;
  for (let i = 0; i < 50 && !state.runs.find(item => item.id === runId)!.tasks[0].validations?.length; i++) tick(state, new Date(now += 1000));
  const run = state.runs.find(item => item.id === runId)!;
  assert.equal(run.tasks[0].validations?.[0].verdict, verdict);
  assert.equal(run.tasks[0].status, verdict === 'reject' ? 'failed' : 'awaiting_validation');
  assert.equal(run.tasks[1].attempts.length, 0);
  assert.ok(['pending', 'settling', 'skipped'].includes(run.tasks[1].status));
  if (verdict === 'insufficient_evidence') {
    const target = run.tasks[0].validations![0].target_hash;
    assert.throws(() => send(state, 'validation.resolve', { run_id: runId, task_run_id: run.tasks[0].id, target_hash: 'stale', decision: 'request_changes', reason: 'Add evidence' }), /changed/);
    send(state, 'validation.resolve', { run_id: runId, task_run_id: run.tasks[0].id, target_hash: target, decision: 'request_changes', reason: 'Add evidence' });
    assert.equal(state.runs.find(item => item.id === runId)!.tasks[0].status, 'retry_wait');
  }
});

test('project flow script requests a new process run and gates its handoff', () => {
  const state = seedState(); const project = send(state, 'company.create_example', {});
  const original = state.project_flows!.find(item => item.project_id === project)!;
  const validator = { id: 'project-review', version: '1.0.0', name: 'Project review', checks: [{ when: 'not_contains', text: 'Evidence', verdict: 'request_changes', reason: 'Provide evidence.' }], otherwise: { verdict: 'accept', reason: 'Evidence provided.' } };
  send(state, 'validator.import', { script: validator });
  const flowId = send(state, 'project_flow.save', { flow: { ...original, acceptance_type: 'script', acceptance_script_id: validator.id, acceptance_script_version: validator.version } }, original.revision);
  const flowRunId = send(state, 'project_flow.start', { flow_id: flowId, input: 'Explore' });
  let now = Date.now() + 1000;
  for (let i = 0; i < 40 && !state.runs.some(run => run.status === 'waiting_human'); i++) tick(state, new Date(now += 1000));
  const first = state.runs.find(run => run.process_id === original.process_ids[0])!;
  send(state, 'human.submit', { run_id: first.id, task_run_id: first.tasks[0].id, output: 'Initial direction' });
  for (let i = 0; i < 50 && state.runs.filter(run => run.process_id === first.process_id).length < 2; i++) tick(state, new Date(now += 1000));
  let flowRun = state.project_flow_runs!.find(item => item.id === flowRunId)!;
  assert.equal(flowRun.nodes[0].previous_reviews?.[0].validation.status, 'changes_requested');
  assert.equal(state.runs.some(run => run.process_id === original.process_ids[1]), false);
  const second = state.runs.find(run => run.id === flowRun.nodes[0].run_id)!;
  for (let i = 0; i < 20 && second.tasks[0].status !== 'waiting_human'; i++) tick(state, new Date(now += 1000));
  send(state, 'human.submit', { run_id: second.id, task_run_id: second.tasks[0].id, output: 'Evidence: reviewed direction' });
  for (let i = 0; i < 50 && !state.runs.some(run => run.process_id === original.process_ids[1]); i++) tick(state, new Date(now += 1000));
  flowRun = state.project_flow_runs!.find(item => item.id === flowRunId)!;
  assert.equal(flowRun.nodes[0].validation?.status, 'accepted');
  assert.ok(state.runs.some(run => run.process_id === original.process_ids[1]));
});

test('metric validator treats partial cost coverage as insufficient evidence', () => {
  const validator = { id: 'budget', version: '1.0.0', name: 'Budget', checks: [{ when: 'metric_above' as const, metric_id: 'cli_cost' as const, threshold: 0.25, verdict: 'reject' as const, reason: 'Over budget' }], otherwise: { verdict: 'accept' as const, reason: 'Within budget' } };
  const metric = { id: 'cli_cost', version: 1, label: 'Cost', source: 'CLI', unit: 'USD', aggregation: 'sum', window: 'completed_at' as const, threshold: null, missing_data: 'partial' as const, value: 0.1, numerator: 0.1, denominator: null, run_ids: ['run'], coverage: '1 of 2', coverage_numerator: 1, coverage_denominator: 2 };
  assert.equal(evaluateValidatorScript(validator, '', [metric]).verdict, 'insufficient_evidence');
  assert.equal(evaluateValidatorScript(validator, '', [{ ...metric, coverage_numerator: 2 }]).verdict, 'accept');
  assert.equal(evaluateValidatorScript(validator, '', [{ ...metric, coverage_numerator: 2, run_ids: [] }]).verdict, 'insufficient_evidence');
  assert.equal(evaluateValidatorScript(validator, '', [{ ...metric, value: 0.3, coverage_numerator: 2 }]).verdict, 'reject');
});

test('structured estimate validator checks every listed idea and rejects missing fields', () => {
  const validator = { id: 'estimates', version: '1.0.0', name: 'Estimates', checks: [{ when: 'items_missing_fields' as const, items_key: 'estimates', shortlist_key: 'shortlist', item_id_field: 'idea_id', required_fields: ['effort', 'time', 'cost'], verdict: 'request_changes' as const, reason: 'Complete the estimates.' }], otherwise: { verdict: 'accept' as const, reason: 'Complete.' } };
  const complete = { shortlist: ['a', 'b'], estimates: [{ idea_id: 'a', effort: 'two people', time: 'one week', cost: 0 }, { idea_id: 'b', effort: 2, time: 'one month', cost: 100 }] };
  assert.equal(evaluateValidatorScript(validator, JSON.stringify(complete)).verdict, 'accept');
  assert.equal(evaluateValidatorScript(validator, JSON.stringify({ ...complete, estimates: [complete.estimates[0]] })).verdict, 'request_changes');
  assert.equal(evaluateValidatorScript(validator, JSON.stringify({ ...complete, estimates: [complete.estimates[0], { ...complete.estimates[1], cost: null }] })).verdict, 'request_changes');
  assert.equal(evaluateValidatorScript(validator, JSON.stringify({ ...complete, shortlist: ['a', 'a'] })).verdict, 'insufficient_evidence');
  assert.equal(evaluateValidatorScript(validator, 'not JSON').verdict, 'insufficient_evidence');
});

test('structured validator compares estimates to captured upstream evidence', () => {
  const validator = { id: 'estimates', version: '1.0.0', name: 'Estimates', checks: [{ when: 'items_missing_fields' as const, items_key: 'estimates', reference_source_id: 'research', reference_list_key: 'shortlist', item_id_field: 'idea_id', required_fields: ['effort', 'time', 'cost'], verdict: 'request_changes' as const, reason: 'Complete the estimates.' }], otherwise: { verdict: 'accept' as const, reason: 'Complete.' } };
  const output = JSON.stringify({ estimates: [{ idea_id: 'a', effort: 1, time: 1, cost: 0 }] });
  assert.equal(evaluateValidatorScript(validator, output, [], [{ source_id: 'research', output: '{"shortlist":["a","b"]}' }]).verdict, 'request_changes');
  assert.equal(evaluateValidatorScript(validator, output, [], [{ source_id: 'research', output: '{"shortlist":["a"]}' }]).verdict, 'accept');
  assert.equal(evaluateValidatorScript(validator, output).verdict, 'insufficient_evidence');
  assert.equal(evaluateValidatorScript(validator, output, [], [{ source_id: 'research', output: 'not json' }]).verdict, 'insufficient_evidence');
});

test('development validation pins the research shortlist and requires estimates for each idea', () => {
  const state = seedState(); const project = send(state, 'company.create_example', {});
  const flow = state.project_flows!.find(item => item.project_id === project)!;
  const researchId = flow.process_ids[1], developmentId = flow.process_ids[2];
  const validator = { id: 'estimates', version: '1.0.0', name: 'Estimates', checks: [{ when: 'items_missing_fields', items_key: 'estimates', reference_source_id: researchId, reference_list_key: 'shortlist', item_id_field: 'idea_id', required_fields: ['effort', 'time', 'cost'], verdict: 'request_changes', reason: 'Complete estimates.' }], otherwise: { verdict: 'accept', reason: 'Complete.' } };
  send(state, 'validator.import', { script: validator });
  for (const processId of [researchId, developmentId]) {
    const draft = structuredClone(state.processes.find(item => item.id === processId)!);
    draft.tasks[0].kind = 'human'; draft.tasks[0].agent_id = null; draft.tasks[0].model_id = null;
    if (processId === developmentId) draft.acceptance_rule = { type: 'script', version: 1, script_id: validator.id, script_version: validator.version };
    send(state, 'process.save', { process: draft }, draft.revision); send(state, 'process.publish', { process_id: processId });
  }
  const flowRunId = send(state, 'project_flow.start', { flow_id: flow.id, input: 'Explore' });
  let now = Date.now() + 1000; let submitted = 0;
  for (let i = 0; i < 240; i++) {
    tick(state, new Date(now += 1000));
    for (const run of [...state.runs]) for (const task of run.tasks) if (task.kind === 'human' && task.status === 'waiting_human' && !task.output) {
      const output = run.process_id === researchId ? JSON.stringify({ shortlist: ['a', 'b'] }) : run.process_id === developmentId ? JSON.stringify({ estimates: submitted++ === 0 ? [{ idea_id: 'a', effort: 1, time: 1, cost: 0 }] : [{ idea_id: 'a', effort: 1, time: 1, cost: 0 }, { idea_id: 'b', effort: 2, time: 2, cost: 5 }] }) : 'Direction';
      send(state, 'human.submit', { run_id: run.id, task_run_id: task.id, output });
    }
    const node = state.project_flow_runs!.find(item => item.id === flowRunId)!.nodes.find(item => item.process_id === developmentId)!;
    if (node.status === 'succeeded') break;
  }
  const devRun = state.runs.find(run => run.process_id === developmentId)!;
  assert.equal(devRun.context_snapshot?.upstream_evidence?.find(item => item.source_id === researchId)?.output, '{"shortlist":["a","b"]}');
  assert.deepEqual(devRun.tasks[0].validations?.map(item => item.verdict), ['request_changes', 'accept']);
  assert.equal(devRun.tasks[0].status, 'succeeded');
});

test('unit closure pins a metric validator and captures all project run evidence', () => {
  const state = seedState(); const projectId = send(state, 'company.create_example', {});
  const project = state.projects.find(item => item.id === projectId)!;
  const ownerId = state.scopes.find(item => item.id === project.scope_id)!.parent_id!;
  const validator = { id: 'budget', version: '1.0.0', name: 'Budget', checks: [{ when: 'metric_above', metric_id: 'cli_cost', threshold: 0.25, verdict: 'reject', reason: 'Over budget' }], otherwise: { verdict: 'accept', reason: 'Within budget' } };
  send(state, 'validator.import', { script: validator });
  const owner = state.scopes.find(item => item.id === ownerId)!;
  send(state, 'scope.closure_rule', { scope_id: ownerId, type: 'script', script_id: 'budget', script_version: '1.0.0' }, owner.revision);
  const flow = state.project_flows!.find(item => item.project_id === projectId)!;
  const flowId = send(state, 'project_flow.start', { flow_id: flow.id, input: 'Explore' });
  let now = Date.now() + 1000;
  for (let i = 0; i < 250; i++) {
    tick(state, new Date(now += 1000));
    for (const run of [...state.runs]) for (const task of run.tasks) if (task.kind === 'human' && task.status === 'waiting_human' && !task.output) send(state, 'human.submit', { run_id: run.id, task_run_id: task.id, output: 'CEO decision' });
    if (state.project_flow_runs!.find(item => item.id === flowId)?.closure_validation) break;
  }
  const flowRun = state.project_flow_runs!.find(item => item.id === flowId)!;
  assert.equal(flowRun.status, 'waiting_human'); assert.equal(flowRun.closure_validation?.status, 'insufficient_evidence');
  assert.equal(flowRun.closure_validation?.metrics?.find(metric => metric.id === 'cli_cost')?.value, null);
  assert.equal(flowRun.closure_validation?.metrics?.[0].run_ids.length, flowRun.nodes.length);
  assert.throws(() => send(state, 'project_flow.validate_closure', { flow_run_id: flowId, target_hash: flowRun.closure_validation!.target_hash, decision: 'accept', reason: 'Override' }), /cannot override/);
});
