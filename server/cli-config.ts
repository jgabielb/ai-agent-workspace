import { emptyConstraints, type CliConfiguration, type CliRunnerKind, type ModelDeployment, type State } from '../src/shared.js';

export const CLI_ROUTES: Record<CliRunnerKind, string> = { claude_cli: 'cli-claude', codex_cli: 'cli-codex' };
export const CLI_WEB_RESEARCH_SUPPORT: Record<CliRunnerKind, boolean> = { claude_cli: true, codex_cli: false };
export function defaultCliConfiguration(): CliConfiguration {
  return {
    settings: {
      enabled: false, timeout_seconds: 120, max_concurrent_calls: 1,
      max_calls_per_run: 6, soft_budget_usd: '0.25',
      requested_models: { claude_cli: null, codex_cli: null },
      web_research_enabled: false, claude_web_max_turns: 6,
    },
    runner_statuses: (['claude_cli', 'codex_cli'] as const).map(runner_kind => ({
      runner_kind, name: runner_kind === 'claude_cli' ? 'Claude CLI' : 'Codex CLI',
      detected: false, authenticated: null, version: null,
      message: 'Not checked by this server yet.', checked_at: '1970-01-01T00:00:00.000Z',
    })),
  };
}
export function cliDeployments(): ModelDeployment[] {
  return (['claude_cli', 'codex_cli'] as const).map(runner_kind => ({
    id: CLI_ROUTES[runner_kind], name: runner_kind === 'claude_cli' ? 'Claude CLI' : 'Codex CLI',
    vendor: runner_kind === 'claude_cli' ? 'Anthropic CLI account' : 'OpenAI CLI account',
    mode: 'cli_test', runner_kind,
    input_per_million_usd: null, output_per_million_usd: null, cached_input_per_million_usd: null,
    description: 'Real text generation through the installed signed-in CLI. Native usage is recorded when reported; price and hard token/spend enforcement are unavailable.',
  }));
}
/** Additive compatibility normalization. Never changes existing rules or histories. */
export function ensureCliConfiguration(state: State): State {
  state.cli ??= defaultCliConfiguration();
  state.cli.settings.web_research_enabled ??= false;
  state.cli.settings.claude_web_max_turns ??= 6;
  state.cli_results ??= [];
  for (const deployment of cliDeployments()) if (!state.models.some(model => model.id === deployment.id)) state.models.push(deployment);
  return state;
}
export function compatibleCliConstraints(original = emptyConstraints()) {
  return {
    ...structuredClone(original), allowed_model_ids: Object.values(CLI_ROUTES),
    budget_usd: null, max_output_tokens: null, max_dynamic_tasks: 0,
  };
}
