export type Money = string;
export type ExecutionMode = 'simulated' | 'cli_test';
export type CliRunnerKind = 'claude_cli' | 'codex_cli';
export type TaskKind = 'agent' | 'human' | 'integration';
export type TaskStatus = 'pending' | 'ready' | 'queued' | 'running' | 'blocked' | 'waiting_human' | 'awaiting_validation' | 'retry_wait' | 'reconciling' | 'settling' | 'cancel_requested' | 'succeeded' | 'failed' | 'cancelled' | 'skipped';
export type RunStatus = 'queued' | 'running' | 'waiting_human' | 'blocked' | 'pause_requested' | 'paused' | 'cancel_requested' | 'reconciling' | 'settling' | 'succeeded' | 'failed' | 'cancelled';

export interface Constraints {
  allowed_model_ids: string[] | null;
  max_output_tokens: number | null;
  budget_usd: Money | null;
  require_approval: boolean;
  max_dynamic_tasks: number | null;
  denied_actions: string[];
  allowed_tool_ids?: string[] | null; denied_tool_ids?: string[];
  allowed_skill_ids?: string[] | null; denied_skill_ids?: string[];
  allowed_memory_ids?: string[] | null; denied_memory_ids?: string[];
}
export interface PolicySource { label: string; rule: string; value: string; }
export interface EffectivePolicy {
  allowed_model_ids: string[];
  max_output_tokens: number;
  budget_usd: Money;
  require_approval: boolean;
  max_dynamic_tasks: number;
  denied_actions: string[];
  provenance: PolicySource[];
  violations: string[];
  enforcement?: { budget: 'enforced' | 'not_configured' | 'unsupported'; output_tokens: 'enforced' | 'not_configured' | 'unsupported' };
  allowed_tool_ids?: string[] | null; denied_tool_ids?: string[];
  allowed_skill_ids?: string[] | null; denied_skill_ids?: string[];
  allowed_memory_ids?: string[] | null; denied_memory_ids?: string[];
}
export interface Scope {
  id: string; name: string; kind: 'workspace' | 'org_unit' | 'project';
  parent_id: string | null; constraints: Constraints; revision: number;
  cli_constraints?: Constraints;
  closure_rule?: AcceptanceRule;
  periodic_review_rule?: AcceptanceRule;
  metric_rules?: MetricRule[];
}
export interface Project { id: string; name: string; description: string; scope_id: string; }
export interface FrameworkManifest {
  id: string; version: string; name: string; description: string;
  roles: { id: string; name: string }[];
  stages: { id: string; name: string; role_id: string; artifacts: string[]; metrics: string[]; skills: string[]; acceptance: string }[];
}
export interface FrameworkAdoption {
  project_id: string; manifest: FrameworkManifest; role_bindings: Record<string, string>; stage_bindings: Record<string, string>;
  stage_activity_bindings?: Record<string, string>;
  revision: number; adopted_at: string;
}
export interface WorkspaceSkill {
  id: string; version: string; name: string; instructions: string; required_tools: string[];
  content_hash: string; imported_at: string;
  files?: { path: string; content: string }[];
}
export interface McpTool { name: string; description: string; input_schema: Record<string, unknown>; schema_hash: string; }
export interface PinnedMcpTool { tool_id: string; server_id: string; server_revision: number; server_identity: { name: string; version: string }; tool: McpTool; }
export interface McpServerConfig {
  id: string; name: string; revision: number;
  transport: 'stdio' | 'http'; command?: string; args?: string[]; url?: string;
  credential_env_var?: string;
  server_identity?: { name: string; version: string }; tools?: McpTool[]; discovered_at?: string;
  tool_changes?: { added: string[]; removed: string[]; changed: string[] };
}
export interface McpCallRequest {
  id: string; run_id: string; task_run_id: string; server_id: string; server_revision: number;
  tool_name: string; tool_id: string; schema_hash: string; arguments: Record<string, unknown>;
  status: 'prepared' | 'dispatching' | 'succeeded' | 'failed' | 'reconciling' | 'cancelled' | 'resolved_unknown' | 'simulated'; created_at: string;
  dispatch_token?: string; ended_at?: string; result?: unknown; error?: string;
  resolution?: { reviewer: string; reason: string; recorded_at: string };
  owner_invocation_id?: string;
}
export interface OrganizationMemory {
  id: string; version: number; scope_id: string;
  kind: 'finding' | 'assumption' | 'decision'; content: string;
  evidence: string; author: string; created_at: string;
  status: 'active' | 'retracted'; share_with_parent: boolean;
  share_with_descendants?: boolean;
  source_validation?: { run_id: string; task_run_id: string; target_hash: string; rule: AcceptanceRule; output: string; reviewed_by: string; reviewed_at: string };
}
export interface OrganizationBrief {
  parent_scope_id: string; child_scope_id: string; revision: number; updated_at: string;
  entries: { memory_id: string; version: number; kind: OrganizationMemory['kind']; excerpt: string; truncated: boolean }[];
}
export interface MetricRule { id: string; version: number; threshold: number | null; comparison: 'minimum' | 'maximum'; }
export interface UnitMetric {
  id: string; version: number; label: string; source: string; unit: string; aggregation: string;
  definition_version?: number;
  window: 'completed_at'; threshold: number | null; missing_data: 'unavailable' | 'partial';
  value: number | null; numerator: number | null; denominator: number | null; run_ids: string[]; coverage: string;
  coverage_numerator?: number; coverage_denominator?: number;
  comparison?: 'minimum' | 'maximum'; assessment?: 'met' | 'not_met' | 'insufficient_evidence' | 'not_configured';
}
export interface UnitReview {
  id: string; scope_id: string; period_start: string; period_end: string; created_at: string;
  metrics: UnitMetric[]; target_hash: string; status: 'pending' | 'accepted' | 'rejected' | 'changes_requested' | 'insufficient_evidence'; reason: string;
  rule?: AcceptanceRule;
  evidence?: { run_id: string; process_version: number; outputs: { task_id: string; status: TaskStatus; output: string | null; team_evidence?: { workers: { id: string; name: string; status: TaskStatus; required: boolean; retained: boolean }[]; revisions: { reason: string; authorized_at: string; authorized_by: string; previous_worker_ids: string[]; retained_worker_ids: string[] }[] } }[] }[];
  reviewer_run_id?: string;
  decisions?: { decision: 'accept' | 'reject' | 'request_changes' | 'insufficient_evidence'; reason: string; target_hash: string; recorded_at: string; reviewer: string }[];
}
export interface ProjectFlow { id: string; project_id: string; name: string; process_ids: string[]; edges: Dependency[]; revision: number; acceptance_rule?: AcceptanceRule; }
export interface FlowValidation { target_hash: string; rule: AcceptanceRule; status: 'pending' | 'accepted' | 'rejected' | 'changes_requested' | 'insufficient_evidence'; reason: string; recorded_at: string; reviewer_run_id?: string; framework_stages?: (FrameworkManifest['stages'][number] & { activity_task_id?: string })[]; metrics?: UnitMetric[]; decisions?: { decision: 'accept' | 'reject' | 'request_changes' | 'insufficient_evidence'; reason: string; target_hash: string; recorded_at: string; reviewer: string }[]; }
export interface ProjectFlowRun { id: string; flow_id: string; project_id: string; name: string; input: string; status: 'running' | 'waiting_human' | 'blocked' | 'succeeded' | 'failed'; nodes: { process_id: string; version: number; run_id: string | null; status: 'pending' | 'running' | 'awaiting_validation' | 'succeeded' | 'failed' | 'skipped'; memory?: OrganizationMemory[]; child_briefs?: OrganizationBrief[]; revoked_memory_ids?: string[]; validation?: FlowValidation; previous_reviews?: { run_id: string; validation: FlowValidation }[]; rework_feedback?: string }[]; edges: Dependency[]; created_at: string; blocker: string | null; acceptance_rule?: AcceptanceRule; closure_rule?: AcceptanceRule; closure_owner_scope_id?: string; closure_metric_rules?: MetricRule[]; closure_validation?: FlowValidation; previous_closure_reviews?: FlowValidation[]; framework?: FrameworkAdoption; framework_review_required?: boolean; capture_upstream_evidence?: boolean; }
export interface Agent {
  id: string; name: string; description: string; category: string;
  instructions: string; model_id: string; scope_id: string;
  constraints: Constraints; revision: number;
}
export interface Vendor { id: string; name: string; status: 'catalog_only'; }
export interface ModelDeployment {
  id: string; name: string; vendor: string; mode: ExecutionMode;
  input_per_million_usd: Money | null; output_per_million_usd: Money | null;
  cached_input_per_million_usd: Money | null; description: string;
  runner_kind?: CliRunnerKind;
}
export interface TaskSpec {
  id: string; name: string; description: string; instructions: string;
  kind: TaskKind; agent_id: string | null; model_id: string | null;
  constraints: Constraints; position: { x: number; y: number };
  allow_dynamic_spawn: boolean;
  agent_snapshot?: Agent;
  web_research?: boolean;
  skill_refs?: { id: string; version: string }[];
  skill_snapshots?: WorkspaceSkill[];
  simulation_tool_calls?: { tool_id: string; arguments: Record<string, unknown> }[];
  team?: AgentTeamConfig;
}
export interface AgentTeamConfig {
  worker_agent_ids: string[]; max_workers: number; concurrency: number; max_calls: number; deadline_seconds: number;
  worker_snapshots?: Agent[];
}
export interface Dependency { id: string; source: string; target: string; }
export interface ProcessGoalSnapshot {
  process_id: string; project_id: string; process_version: number; process_name: string;
  goal: string; goal_source: 'explicit' | 'description' | 'name'; content_hash: string;
}
export interface ProcessContextSnapshot {
  schema_version: 1; ancestors: ProcessGoalSnapshot[]; process: ProcessGoalSnapshot;
  run_objective: string; context_hash: string;
  memory?: OrganizationMemory[];
  child_briefs?: OrganizationBrief[];
  upstream_evidence?: { source_id: string; run_id: string; output: string }[];
  framework?: { id: string; version: string; name: string; adoption_revision: number; stages: { id: string; name: string; role_id: string; role_scope_id: string; activity_task_id?: string; artifacts: string[]; metrics: string[]; skills: string[]; acceptance: string }[] };
}
export interface TaskContextSnapshot {
  schema_version: 1; process_context: ProcessContextSnapshot;
  task_spec_id: string; task_name: string; task_objective: string;
  task_instructions: string; agent_instructions: string; task_input: string;
  review_feedback: string | null; input_truncated: boolean; context_hash: string;
  web_research?: boolean;
  skills?: WorkspaceSkill[];
  team_protocol?: { phase: 'planning' | 'synthesis'; workers: { id: string; name: string; role: string }[]; max_workers: number; max_calls: number };
}
export interface ProcessVersion {
  version: number; name: string; description: string; project_id: string;
  tasks: TaskSpec[]; edges: Dependency[]; constraints: Constraints;
  published_at: string; content_hash: string;
  execution_mode?: ExecutionMode;
  goal?: string; parent_process_id?: string | null; goal_ancestry?: ProcessGoalSnapshot[];
  owner_scope_id?: string | null;
  acceptance_rule?: AcceptanceRule;
}
export interface AcceptanceRule { version: number; type: 'completeness' | 'human' | 'script' | 'agent'; script_id?: string; script_version?: string; script_snapshot?: import('./validator-script').ValidatorScript; agent_id?: string; agent_snapshot?: Agent; rubric?: string; }
export interface ProcessDefinition {
  id: string; name: string; description: string; project_id: string;
  tasks: TaskSpec[]; edges: Dependency[]; constraints: Constraints;
  revision: number; published_version: number | null; versions: ProcessVersion[];
  layout_revision?: number;
  updated_at: string;
  execution_mode?: ExecutionMode;
  goal?: string; parent_process_id?: string | null;
  owner_scope_id?: string | null;
  acceptance_rule?: AcceptanceRule;
}
export interface Invocation {
  id: string; status: 'prepared' | 'dispatching' | 'running' | 'reconciling' | 'succeeded' | 'failed' | 'cancelled';
  model_id: string | null; reserved_usd: Money; cost_usd: Money;
  input_tokens: number; output_tokens: number; cached_input_tokens: number;
  started_at: string | null; ended_at: string | null;
  runner_kind?: CliRunnerKind; dispatch_token?: string; runner_instance_id?: string;
  requested_model?: string | null; reported_model?: string | null;
  usage_status?: 'simulated' | 'reported' | 'partial' | 'unavailable';
  cost_status?: 'simulated' | 'cli_estimate' | 'unavailable' | 'not_applicable';
  error?: string | null;
  context_snapshot?: TaskContextSnapshot; prompt_snapshot?: string; prompt_hash?: string;
  web_research?: boolean;
}
export interface TaskAttempt {
  id: string; number: number; status: 'active' | 'suspended' | 'succeeded' | 'failed' | 'cancelled';
  started_at: string; ended_at: string | null; invocations: Invocation[];
  error: string | null;
  output?: string | null;
  context_snapshot?: TaskContextSnapshot;
}
export interface TaskRun {
  id: string; task_spec_id: string; spec: TaskSpec; name: string; kind: TaskKind;
  model_id: string | null; status: TaskStatus; attempts: TaskAttempt[];
  output: string | null; input_summary: string;
  input_tokens: number; output_tokens: number; cached_input_tokens: number;
  cost_usd: Money; reserved_usd: Money;
  started_at: string | null; ended_at: string | null;
  delegation_parent_task_run_id: string | null; generated: boolean;
  policy_snapshot: EffectivePolicy; blocker: string | null; spawned: boolean;
  mcp_tool_snapshots?: PinnedMcpTool[];
  usage_status?: 'simulated' | 'reported' | 'partial' | 'unavailable';
  cost_status?: 'simulated' | 'cli_estimate' | 'partial' | 'unavailable' | 'not_applicable';
  unknown_cost_invocations?: number;
  process_context?: ProcessContextSnapshot; context_snapshot?: TaskContextSnapshot; input_truncated?: boolean;
  validations?: { rule: AcceptanceRule; target_hash: string; verdict: 'accept' | 'reject' | 'request_changes' | 'insufficient_evidence'; reason: string; recorded_at: string }[];
  team_execution?: { phase: 'waiting' | 'synthesizing' | 'complete' | 'blocked'; plan: string; plan_hash: string; worker_ids: string[]; deadline_at: string; calls_reserved: number; evidence_version?: 1; revisions?: { previous_worker_ids: string[]; retained_worker_ids: string[]; reason: string; authorized_at: string; authorized_by: string }[] };
  team_worker?: { leader_task_run_id: string; required: boolean };
  validation_executor?: { validator_task_run_id: string; target_hash: string };
  validates_task_run_id?: string;
}
export interface Approval {
  id: string; run_id: string; task_run_id: string; target_hash: string;
  status: 'pending' | 'approved' | 'rejected' | 'changes_requested';
  created_at: string; decided_at: string | null; comment: string;
  output_preview: string; consumed: boolean;
  phase?: 'pre_dispatch' | 'accept_output';
  evidence_notes?: { reason: string; recorded_at: string; reviewer: string; target_hash: string }[];
}
export interface ProcessRun {
  id: string; process_id: string; process_version: number; name: string;
  project_id: string; status: RunStatus; execution_mode: ExecutionMode;
  created_at: string; ended_at: string | null; tasks: TaskRun[];
  edges: Dependency[]; approvals: Approval[]; graph_revision: number;
  budget_usd: Money; cost_usd: Money; reserved_usd: Money;
  stop_intent: boolean; input: string;
  process_snapshot?: ProcessVersion;
  scope_ids?: string[];
  cost_status?: 'simulated' | 'cli_estimate' | 'partial' | 'unavailable' | 'not_applicable';
  unknown_cost_invocations?: number;
  context_snapshot?: ProcessContextSnapshot;
  cli_web_research_allowed?: boolean;
  framework?: FrameworkAdoption;
  flow_review?: { flow_run_id: string; process_id: string; target_hash: string; kind?: 'closure' };
  unit_review?: { review_id: string; target_hash: string };
}
export interface CliRunnerStatus {
  runner_kind: CliRunnerKind; name: string; detected: boolean;
  authenticated: boolean | null; version: string | null;
  message: string; checked_at: string; auth_method?: string | null;
  web_research_supported?: boolean; web_research_message?: string;
}
export interface CliSettings {
  enabled: boolean; timeout_seconds: number; max_concurrent_calls: number;
  max_calls_per_run: number; soft_budget_usd: Money;
  requested_models: Record<CliRunnerKind, string | null>;
  web_research_enabled?: boolean; claude_web_max_turns?: number;
}
export interface CliConfiguration { settings: CliSettings; runner_statuses: CliRunnerStatus[]; pending_result_commits?: number; }
export interface CliWebActivity {
  id: string; tool: 'web_search' | 'web_fetch'; status: 'succeeded' | 'failed' | 'unknown';
  query: string | null; url: string | null; source_urls: string[]; error: string | null;
}
export interface CliWebSource {
  url: string; title: string | null; provenance: 'tool_result' | 'model_reported';
}
export interface CliResultRecord {
  id: string; invocation_id: string; run_id: string; task_run_id: string;
  runner_kind: CliRunnerKind; dispatch_token: string;
  status: 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  output: string | null; requested_model: string | null; reported_model: string | null;
  input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null;
  cache_write_tokens: number | null; reasoning_tokens: number | null;
  cost_estimate_usd: Money | null; cost_basis: 'cli_reported_estimate' | 'unavailable';
  session_id: string | null; recorded_at: string; duration_ms: number;
  error: string | null; exit_code: number | null; evidence_hash: string;
  process_closed?: boolean;
  web_research_requested?: boolean;
  web_evidence_status?: 'not_requested' | 'observed' | 'missing' | 'failed' | 'partial';
  web_activity?: CliWebActivity[]; sources?: CliWebSource[];
  reported_models?: string[];
}
export interface CliRunnerRequest {
  invocation_id: string; run_id: string; task_run_id: string; dispatch_token: string;
  runner_kind: CliRunnerKind; prompt: string; requested_model: string | null;
  timeout_seconds: number; soft_budget_usd: Money;
  web_research?: boolean; max_turns?: number;
  mcp_required?: boolean;
}
export interface CostEntry {
  id: string; charge_id: string; invocation_id: string; run_id: string;
  task_run_id: string; model_id: string | null; amount_usd: Money;
  input_tokens: number; output_tokens: number; cached_input_tokens: number;
  basis: 'simulated'; recorded_at: string;
}
export interface AuditEvent {
  id: string; sequence: number; type: string; message: string;
  run_id: string | null; task_run_id: string | null; recorded_at: string;
}
export interface State {
  schema_version: 1; revision: number;
  workspace: { id: string; name: string; owner: string };
  scopes: Scope[]; projects: Project[]; agents: Agent[];
  models: ModelDeployment[]; vendors: Vendor[];
  processes: ProcessDefinition[]; runs: ProcessRun[];
  ledger: CostEntry[]; events: AuditEvent[];
  effective_policies: Record<string, EffectivePolicy>;
  published_effective_policies?: Record<string, EffectivePolicy>;
  cli?: CliConfiguration;
  cli_results?: CliResultRecord[];
  project_flows?: ProjectFlow[]; project_flow_runs?: ProjectFlowRun[];
  organization_memory?: OrganizationMemory[];
  organization_briefs?: OrganizationBrief[];
  frameworks?: FrameworkManifest[]; framework_adoptions?: FrameworkAdoption[];
  skills?: WorkspaceSkill[];
  validator_scripts?: import('./validator-script').ValidatorScript[];
  mcp_servers?: McpServerConfig[];
  mcp_calls?: McpCallRequest[];
  unit_reviews?: UnitReview[];
}
export interface LocalCommand {
  type: 'process.save' | 'process.create' | 'process.publish' | 'process.start' | 'process.layout' |
    'scope.create' | 'scope.closure_rule' | 'scope.review_rule' | 'scope.metric_rules' | 'project.create' | 'company.create_example' | 'memory.record' | 'memory.promote' | 'memory.revise' | 'unit_review.create' | 'unit_review.decide' |
    'project_flow.save' | 'project_flow.start' | 'project_flow.validate' | 'project_flow.validate_closure' | 'project_flow.rework_closure' | 'framework.import' | 'framework.adopt' | 'skill.import' | 'validator.import' | 'mcp.server.save' | 'mcp.call.prepare' | 'mcp.call.resolve' |
    'agent.save' | 'policy.save' | 'approval.decide' | 'validation.resolve' | 'team.revise_plan' | 'run.pause' | 'run.resume' |
    'run.cancel' | 'run.add_verification' | 'team.retry_worker' | 'human.submit' | 'cli.configure' | 'cli.create_example';
  payload: Record<string, unknown>;
  expected_revision?: number;
  idempotency_key: string;
}
export interface CommandResponse { state: State; result: { id: string; message: string; run_id?: string; replayed?: boolean }; }
export const emptyConstraints = (): Constraints => ({
  allowed_model_ids: null, max_output_tokens: null, budget_usd: null,
  require_approval: false, max_dynamic_tasks: null, denied_actions: [],
});
