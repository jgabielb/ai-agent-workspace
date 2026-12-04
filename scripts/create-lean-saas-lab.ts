import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore, type WorkspaceStore } from '../server/store.js';
import { saasDiscovery } from '../src/framework.js';
import { emptyConstraints, type LocalCommand, type TaskSpec } from '../src/shared.js';

/** Populate an empty store without running the workflow or invoking a model. */
export async function populateLeanSaasLab(store: WorkspaceStore) {
  const send = (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => store.execute({ type, payload, expected_revision, idempotency_key: randomUUID() });
  // This is a newly initialized, isolated store; keep the seeded stable workspace IDs.
  await store.db.query("UPDATE local_workspace SET document = jsonb_set(jsonb_set(document, '{workspace,name}', to_jsonb($1::text)), '{scopes,0,name}', to_jsonb($1::text)) WHERE id = $2", ['Lean SaaS Lab', 'personal-workspace']);
  await send('cli.configure', { enabled: true, prepare_compatible_profiles: true, timeout_seconds: 240, max_calls_per_run: 6, max_concurrent_calls: 1, soft_budget_usd: '2', web_research_enabled: true, claude_web_max_turns: 6, requested_models: { claude_cli: 'sonnet', codex_cli: null } });
  let state = await store.getState(); const root = state.scopes.find(scope => scope.kind === 'workspace')!;
  await send('policy.save', { scope_id: root.id, execution_mode: 'cli_test', constraints: { ...root.cli_constraints!, max_dynamic_tasks: 1 } }, root.revision);
  const company = (await send('scope.create', { parent_id: root.id, name: 'Lean SaaS Studio' })).result.id;
  const research = (await send('scope.create', { parent_id: company, name: 'Research' })).result.id;
  const development = (await send('scope.create', { parent_id: company, name: 'Development' })).result.id;
  const marketing = (await send('scope.create', { parent_id: company, name: 'Marketing' })).result.id;
  const project = (await send('project.create', { parent_id: company, name: 'Lean SaaS discovery - evidence lab', description: 'Research and compare feasible low-overhead SaaS opportunities, then prepare build, launch and CEO decision briefs.' })).result.id;
  const agents: Record<string, string> = {};
  const definitions = [
    ['scout', 'Evidence researcher', research, 'cli-claude', 'Find reliable primary evidence and clearly distinguish what sources establish from inference.'],
    ['analyst', 'Opportunity analyst', research, 'cli-codex', 'Challenge assumptions, compare options consistently, and surface missing evidence.'],
    ['engineer', 'Technical estimator', development, 'cli-codex', 'Design practical small-team MVPs and explain estimates, assumptions, and cost drivers.'],
    ['reviewer', 'Feasibility reviewer', development, 'cli-claude', 'Find the important engineering, cost, operational and delivery risks without inventing numbers.'],
    ['marketer', 'Go-to-market strategist', marketing, 'cli-claude', 'Design small, measurable customer validation experiments without unsupported claims.'],
    ['growthreview', 'Experiment reviewer', marketing, 'cli-codex', 'Critique customer experiments, measurements and outreach claims.'],
    ['chief', 'Chief of staff', company, 'cli-claude', 'Synthesize evidence into a balanced decision memo; preserve source links and uncertainty.'],
  ] as const;
  for (const [key, name, scope, model, instructions] of definitions) agents[key] = (await send('agent.save', { agent: { name, scope_id: scope, model_id: model, category: name, description: instructions, instructions, constraints: emptyConstraints() } })).result.id;
  const skills = [
    ['lab-evidence', 'Evidence discipline', 'Distinguish sourced observations, estimates, assumptions and open questions. Cite each material factual claim with its source URL; never invent a source.'],
    ['lab-scorecard', 'Opportunity scorecard', 'Compare the same ideas on urgency, buyer access, willingness to pay evidence, competitive differentiation, build effort, operating burden and unresolved risks. Explain missing evidence and confidence.'],
    ['lab-feasibility', 'Lean feasibility', 'For each idea separate one-time effort from recurring infrastructure/vendor costs, user acquisition and payroll. Give ranges, units, drivers and assumptions rather than false precision.'],
    ['lab-launch', 'Validation playbook', 'Propose low-cost, measurable tests with target buyer, channel, offer, owner-hours, cost assumptions, success threshold, stop condition and next decision.'],
  ] as const;
  for (const [id, name, instructions] of skills) await send('skill.import', { id, name, version: '1.0.0', instructions, required_tools: [] });
  for (const [content, evidence] of [
    ['Planning assumption: $500/month is an unverified operating budget; whether it includes customer acquisition is undecided, and payroll is excluded until the CEO specifies otherwise.', 'Inherited from earlier Lean SaaS planning; not an approved budget.'],
    ['Planning assumption: the target geography and buyer segment are undecided. Name the market assumed and identify what changes if it differs.', 'Unresolved venture direction.'],
  ]) await send('memory.record', { scope_id: company, kind: 'assumption', content, evidence, share_with_parent: false, share_with_descendants: true });

  const task = (name: string, kind: 'agent' | 'human', instructions: string, agent?: string, skill?: string, web = false): TaskSpec => ({
    id: randomUUID(), name, kind, description: instructions, instructions, agent_id: agent ? agents[agent] : null,
    model_id: agent ? definitions.find(item => item[0] === agent)![3] : null,
    constraints: emptyConstraints(), position: { x: 80, y: 120 }, allow_dynamic_spawn: false,
    ...(skill ? { skill_refs: [{ id: skill, version: '1.0.0' }] } : {}), ...(web ? { web_research: true } : {}),
  });
  const processes: Record<string, string> = {}; const activity: Record<string, string> = {};
  async function make(key: string, name: string, scope: string, goal: string, tasks: TaskSpec[], parent?: string) {
    const created = await send('process.create', { project_id: project, owner_scope_id: scope, name, goal, execution_mode: 'cli_test', ...(parent ? { parent_process_id: parent } : {}) });
    const draft = structuredClone(created.state.processes.find(item => item.id === created.result.id)!);
    draft.tasks = tasks.map((item, index) => ({ ...item, position: { x: 80 + index * 310, y: 140 } }));
    draft.edges = draft.tasks.slice(1).map((item, index) => ({ id: randomUUID(), source: draft.tasks[index].id, target: item.id }));
    await send('process.save', { process: draft }, draft.revision); await send('process.publish', { process_id: draft.id });
    processes[key] = draft.id; activity[key] = draft.tasks.at(-1)!.id;
  }
  await make('direction', 'CEO direction', company, 'Define the venture decision, constraints and open questions for a lean SaaS discovery.', [task('Provide CEO direction', 'human', 'State the target customer or say undecided, geography, available team and time, operating and acquisition budgets, non-goals and any constraints. Mark unconfirmed figures as assumptions. You can use the suggested starter direction from the workspace guide.')]);
  const scout = task('Research real demand and alternatives', 'agent', 'Perform current web research for 2-3 narrow B2B SaaS problems suitable for a 1-3 person team. Find concrete buyer pain, existing alternatives and indicative pricing when available. Include source titles, absolute URLs, dates where visible, and distinguish evidence from inference. If search fails or sources do not support a claim, say so. Avoid invented market sizes, customers or interviews. End with compact source-linked evidence under 3,500 characters.', 'scout', 'lab-evidence', true);
  const shortlist = task('Challenge and shortlist opportunities', 'agent', 'Using only the supplied research evidence and CEO direction, compare the opportunities and select at most two. For each use a stable idea ID, buyer and painful job, proposed solution, evidence with existing URLs, competing alternatives, critical unknowns, confidence and cheapest next validation. Do not assert that assumptions are facts. Make tradeoffs explicit and keep the final shortlist under 3,500 characters.', 'analyst', 'lab-scorecard');
  shortlist.team = { worker_agent_ids: [agents.analyst], max_workers: 1, concurrency: 1, max_calls: 3, deadline_seconds: 600 };
  await make('research', 'Opportunity research', research, 'Produce a sourced, skeptical shortlist of up to two viable lean SaaS ideas.', [scout, shortlist], processes.direction);
  await make('development', 'MVP and feasibility', development, 'Estimate the smallest credible build and operating footprint for each shortlisted opportunity.', [
    task('Scope and estimate each idea', 'agent', 'For every shortlisted idea ID, define the smallest testable MVP, what is excluded, simple architecture and key integrations. Give person-week ranges, elapsed time, required roles and monthly infrastructure/vendor costs at low and higher usage. State usage assumptions, free-tier dependencies, unknowns and whether the $500/month assumption covers the item. Separate payroll and acquisition. Use cited price inputs only when already supplied; otherwise label estimates unverified. Stay under 3,500 characters.', 'engineer', 'lab-feasibility'),
    task('Challenge the feasibility brief', 'agent', 'Review each idea against the supplied CEO constraints and estimates. Identify missing cost drivers, integration/security/maintenance risks, fragile assumptions and the cheapest way to reduce each risk. Produce a compact comparable estimate per idea ID and flag anything not supported by evidence. Stay under 3,000 characters.', 'reviewer', 'lab-feasibility'),
  ], processes.direction);
  await make('marketing', 'Customer validation and launch', marketing, 'Design realistic, inexpensive tests of demand for each shortlisted idea.', [
    task('Design validation experiments', 'agent', 'For each idea ID and supplied buyer evidence, propose a two-to-four-week validation experiment: buyer, interview/recruitment channel, offer, concrete message, number of contacts, staff hours, cash budget, success and stop thresholds, and next decision. Separate assumptions from established evidence, disclose the market assumed, and avoid claims of traction. Stay under 3,000 characters.', 'marketer', 'lab-launch'),
    task('Check the experiment and draft outreach', 'agent', 'Stress-test each proposed experiment for practical reach, measurement, cost and false positives. Provide one honest outreach message and landing-page headline per idea ID; no fabricated claims. Highlight dependencies and the cheapest first action. Stay under 2,500 characters.', 'growthreview', 'lab-launch'),
  ], processes.direction);
  await make('decision', 'CEO decision', company, 'Provide a transparent recommendation and record the CEO decision.', [
    task('Prepare decision memo', 'agent', 'Compare all shortlisted idea IDs using supplied research, feasibility and experiments. Give a concise table: buyer pain and evidence, alternatives, build time and recurring costs, validation plan, biggest risks, confidence and open questions. Recommend proceed to validation, defer or stop, and explain what evidence would change the recommendation. Preserve source links and clearly label the $500/month figure as an assumption unless explicitly confirmed. Do not claim an idea is validated. Stay under 3,500 characters.', 'chief', 'lab-scorecard'),
    task('Record CEO decision', 'human', 'Read the decision memo, record proceed to validation, defer or stop for each idea, and explain the decision and any confirmed constraints. This is the human decision; do not treat the agent recommendation as approval.'),
  ], processes.direction);
  const links: [string, string][] = [['direction','research'], ['direction','development'], ['research','development'], ['direction','marketing'], ['research','marketing'], ['development','marketing'], ['direction','decision'], ['research','decision'], ['development','decision'], ['marketing','decision']];
  const flow = (await send('project_flow.save', { flow: { project_id: project, name: 'Evidence to CEO decision', process_ids: ['direction','research','development','marketing','decision'].map(key => processes[key]), edges: links.map(([source, target]) => ({ id: randomUUID(), source: processes[source], target: processes[target] })), acceptance_type: 'human' } })).result.id;
  await send('framework.import', { manifest: saasDiscovery });
  await send('framework.adopt', { project_id: project, framework_id: saasDiscovery.id, version: saasDiscovery.version, role_bindings: { ceo: company, research, development, marketing }, stage_bindings: { direction: processes.direction, research: processes.research, development: processes.development, marketing: processes.marketing, decision: processes.decision }, stage_activity_bindings: { direction: activity.direction, research: activity.research, development: activity.development, marketing: activity.marketing, decision: activity.decision } }, 0);
  state = await store.getState();
  return { project, flow, company, processes, activity, state };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = resolve(process.argv[2] ?? '.workspaces/lean-saas-lab');
  await mkdir(resolve(directory, '..'), { recursive: true });
  await mkdir(directory); // Refuse to overwrite an existing workspace.
  const store = await createStore(resolve(directory, 'postgres'));
  try { const result = await populateLeanSaasLab(store); console.log(JSON.stringify({ directory, project: result.project, flow: result.flow, processes: result.processes }, null, 2)); }
  finally { await store.close(); }
}
