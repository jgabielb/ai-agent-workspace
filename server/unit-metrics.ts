import Decimal from 'decimal.js';
import type { ProcessRun, State, UnitMetric } from '../src/shared.js';

/** Capture only completed runs owned by this unit in the half-open review window. */
export function captureUnitMetrics(state: State, scopeId: string, start: string, end: string): UnitMetric[] {
  const runs = state.runs.filter(run => run.process_snapshot?.owner_scope_id === scopeId && run.ended_at && run.ended_at >= start && run.ended_at < end);
  return captureMetricsForRuns(state, runs, scopeId);
}
export function captureMetricsForRuns(state: State, runs: ProcessRun[], scopeId: string): UnitMetric[] {
  const workRuns = runs.filter(run => !run.flow_review && !run.unit_review);
  const tasks = workRuns.flatMap(run => run.tasks);
  const terminal = tasks.filter(task => !task.team_worker && !task.validates_task_run_id && !workRuns.find(run => run.tasks.some(item => item.id === task.id))!.edges.some(edge => edge.source === task.id));
  const reviewed = tasks.filter(task => !task.team_worker && !task.validates_task_run_id && task.validations?.some(validation => ['accept', 'reject', 'request_changes'].includes(validation.verdict)));
  const firstPass = reviewed.filter(task => task.attempts.length <= 1 && task.validations?.find(validation => ['accept', 'reject', 'request_changes'].includes(validation.verdict))?.verdict === 'accept').length;
  const rework = tasks.reduce((count, task) => count + task.attempts.filter(attempt => attempt.error === 'rework_requested').length, 0);
  const durationRuns = workRuns.filter(run => run.ended_at && Number.isFinite(Date.parse(run.created_at)) && Number.isFinite(Date.parse(run.ended_at)));
  const durations = durationRuns.map(run => (Date.parse(run.ended_at!) - Date.parse(run.created_at)) / 1000);
  const cliRuns = runs.filter(run => run.execution_mode === 'cli_test' && run.tasks.some(task => task.attempts.some(attempt => attempt.invocations.some(invocation => invocation.runner_kind && invocation.dispatch_token))));
  const calls = cliRuns.flatMap(run => run.tasks.flatMap(task => task.attempts.flatMap(attempt => attempt.invocations.filter(invocation => invocation.runner_kind && invocation.dispatch_token))));
  const results = calls.map(call => (state.cli_results ?? []).find(result => result.invocation_id === call.id));
  const known = results.filter(result => result?.cost_estimate_usd !== null && result?.cost_estimate_usd !== undefined);
  const cliCost = known.reduce((total, result) => total.plus(result!.cost_estimate_usd!), new Decimal(0));
  const metric = (id: string, label: string, source: string, unit: string, aggregation: string, numerator: number | null, denominator: number | null, coverage: string, missing_data: UnitMetric['missing_data'] = 'unavailable'): UnitMetric => ({
    id, version: 1, label, source, unit, aggregation, window: 'completed_at', threshold: null, missing_data,
    value: numerator === null || denominator === 0 ? null : denominator === null ? numerator : numerator / denominator,
    numerator, denominator, run_ids: workRuns.map(run => run.id), coverage, definition_version: 2,
  });
  const metrics = [
    metric('deliverable_coverage', 'Deliverable coverage', 'Terminal task status and output', 'ratio', 'completed outputs / terminal tasks', terminal.filter(task => task.status === 'succeeded' && !!task.output?.trim()).length, terminal.length, `${terminal.length} terminal tasks`),
    { ...metric('first_pass_acceptance', 'First-pass acceptance', 'Recorded task validations and attempts', 'ratio', 'accepted on first pass / tasks with a decisive verdict', firstPass, reviewed.length, `${reviewed.length} tasks with decisive verdicts`), definition_version: 3, run_ids: workRuns.filter(run => run.tasks.some(task => reviewed.includes(task))).map(run => run.id) },
    metric('rework', 'Task rework', 'Task attempt review outcomes', 'attempts', 'sum', rework, null, `${tasks.length} tasks`),
    { ...metric('elapsed', 'Mean process elapsed time', 'Run creation and completion timestamps', 'seconds', 'mean', durations.reduce((a, b) => a + b, 0), durations.length, `${durations.length} complete timestamps`), run_ids: durationRuns.map(run => run.id) },
    { ...metric('cli_cost', 'Reported CLI estimate', 'CLI invocation result ledger', 'USD', 'sum of reported estimates', known.length ? cliCost.toNumber() : null, null, `${known.length} of ${calls.length} dispatched calls have estimates`, 'partial'), run_ids: cliRuns.map(run => run.id), coverage_numerator: known.length, coverage_denominator: calls.length },
  ];
  const rules = state.scopes.find(scope => scope.id === scopeId)?.metric_rules ?? [];
  return metrics.map(item => {
    const rule = rules.find(candidate => candidate.id === item.id);
    if (!rule || rule.threshold === null) return { ...item, version: rule?.version ?? item.version, comparison: rule?.comparison, assessment: 'not_configured' as const };
    let assessment: UnitMetric['assessment'];
    if (item.value === null) assessment = 'insufficient_evidence';
    else if (item.id === 'cli_cost' && known.length < calls.length) {
      // Reported costs are nonnegative lower bounds, so only one-sided conclusions are safe.
      assessment = rule.comparison === 'maximum' && item.value > rule.threshold ? 'not_met'
        : rule.comparison === 'minimum' && item.value >= rule.threshold ? 'met' : 'insufficient_evidence';
    } else assessment = (rule.comparison === 'minimum' ? item.value >= rule.threshold : item.value <= rule.threshold) ? 'met' : 'not_met';
    return { ...item, version: rule.version, threshold: rule.threshold, comparison: rule.comparison, assessment };
  });
}
