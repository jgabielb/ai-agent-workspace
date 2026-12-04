import type { CliResultRecord, ProcessRun } from './shared';

/** Coverage is based on dispatched calls, including calls whose result has not arrived. */
export function cliCostCoverage(runs: ProcessRun[], results: CliResultRecord[]) {
  const calls = runs.flatMap(run => run.tasks.flatMap(task => task.attempts.flatMap(attempt => attempt.invocations)))
    .filter(call => call.runner_kind && call.dispatch_token);
  const resultByInvocation = new Map(results.map(result => [result.invocation_id, result]));
  const known = calls.map(call => resultByInvocation.get(call.id)).filter((result): result is CliResultRecord => result?.cost_estimate_usd != null);
  return { dispatched: calls.length, reported: known.length, missing: calls.length - known.length,
    knownTotal: known.length ? known.reduce((sum, result) => sum + Number(result.cost_estimate_usd), 0) : null };
}
