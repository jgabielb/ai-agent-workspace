import { z } from 'zod';
import Ajv from 'ajv';
import type { FrameworkManifest, State } from './shared';

const identifier = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const text = z.string().trim().min(1).max(4000);
export const frameworkSchema = z.object({
  id: identifier, version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/), name: text, description: text,
  roles: z.array(z.object({ id: identifier, name: text }).strict()).min(1).max(30),
  stages: z.array(z.object({ id: identifier, name: text, role_id: identifier, artifacts: z.array(text).max(20), metrics: z.array(identifier).max(20), skills: z.array(identifier).max(20), acceptance: text }).strict()).min(1).max(30),
}).strict().superRefine((manifest, context) => {
  const roleIds = new Set(manifest.roles.map(role => role.id));
  if (roleIds.size !== manifest.roles.length || new Set(manifest.stages.map(stage => stage.id)).size !== manifest.stages.length) context.addIssue({ code: 'custom', message: 'Role and stage IDs must be unique.' });
  if (manifest.stages.some(stage => !roleIds.has(stage.role_id))) context.addIssue({ code: 'custom', message: 'Every stage must reference a declared role.' });
});

export function compareFrameworks(previous: FrameworkManifest, next: FrameworkManifest): string[] {
  const changes: string[] = [];
  if (previous.name !== next.name) changes.push(`Name: ${previous.name} → ${next.name}`);
  if (previous.description !== next.description) changes.push('Description changed.');
  for (const role of next.roles) {
    const old = previous.roles.find(item => item.id === role.id);
    if (!old) changes.push(`Role added: ${role.name}`);
    else if (old.name !== role.name) changes.push(`Role renamed: ${old.name} → ${role.name}`);
  }
  for (const role of previous.roles) if (!next.roles.some(item => item.id === role.id)) changes.push(`Role removed: ${role.name}`);
  for (const stage of next.stages) {
    const old = previous.stages.find(item => item.id === stage.id);
    if (!old) { changes.push(`Stage added: ${stage.name}`); continue; }
    if (old.name !== stage.name) changes.push(`Stage renamed: ${old.name} → ${stage.name}`);
    if (old.role_id !== stage.role_id) changes.push(`${stage.name}: assigned role changed.`);
    for (const key of ['artifacts', 'metrics', 'skills'] as const) if (JSON.stringify(old[key]) !== JSON.stringify(stage[key])) changes.push(`${stage.name}: ${key} changed from ${old[key].join(', ') || 'none'} to ${stage[key].join(', ') || 'none'}.`);
    if (old.acceptance !== stage.acceptance) changes.push(`${stage.name}: acceptance changed from “${old.acceptance}” to “${stage.acceptance}”.`);
  }
  for (const stage of previous.stages) if (!next.stages.some(item => item.id === stage.id)) changes.push(`Stage removed: ${stage.name}`);
  if (previous.id !== next.id) changes.unshift(`Framework changed from ${previous.name} to ${next.name}.`);
  return changes;
}

/** Checks only requirements represented by the current data model; artifact quality still needs review. */
export function frameworkBindingIssues(state: State, projectId: string, manifest: FrameworkManifest, roles: Record<string, string>, stages: Record<string, string>, activities: Record<string, string> = {}): string[] {
  const issues: string[] = [];
  const metricIds = ['deliverable_coverage', 'first_pass_acceptance', 'rework', 'elapsed', 'cli_cost'];
  for (const role of manifest.roles) if (!state.scopes.some(scope => scope.id === roles[role.id] && scope.kind !== 'project')) issues.push(`${role.name}: choose an organizational role binding.`);
  for (const stage of manifest.stages) {
    const process = state.processes.find(item => item.id === stages[stage.id] && item.project_id === projectId);
    if (!process) { issues.push(`${stage.name}: choose a process in this project.`); continue; }
    const version = process.versions.find(item => item.version === process.published_version);
    if (!version) { issues.push(`${stage.name}: publish the bound process.`); continue; }
    const activity = activities[stage.id] ? version.tasks.find(task => task.id === activities[stage.id]) : undefined;
    if (activities[stage.id] && !activity) issues.push(`${stage.name}: bound activity is absent from the published process.`);
    if (roles[stage.role_id] && version.owner_scope_id !== roles[stage.role_id]) issues.push(`${stage.name}: published process owner does not match its role binding.`);
    for (const metric of stage.metrics) if (!metricIds.includes(metric)) issues.push(`${stage.name}: metric ${metric} is unavailable.`);
    for (const skillId of stage.skills) {
      const candidates = (activities[stage.id] ? activity ? [activity] : [] : version.tasks).filter(task => task.skill_snapshots?.some(item => item.id === skillId));
      if (!candidates.length) { issues.push(`${stage.name}: bound ${activities[stage.id] ? 'activity does' : 'published tasks do'} not include skill ${skillId}.`); continue; }
      const toolReady = (task: typeof candidates[number]) => {
        const skill = task.skill_snapshots!.find(item => item.id === skillId)!;
        return skill.required_tools.every(toolId => {
          if (version.execution_mode === 'cli_test') return false;
          const matches = (state.mcp_servers ?? []).flatMap(server => (server.tools ?? []).filter(tool => server.id + '/' + tool.name === toolId).map(tool => ({ server, tool })));
          const calls = (task.simulation_tool_calls ?? []).filter(call => call.tool_id === toolId);
          if (matches.length !== 1 || !matches[0].server.server_identity || !calls.length) return false;
          try { const validate = new Ajv({ strict: true, allErrors: true }).compile(matches[0].tool.input_schema); return calls.every(call => validate(call.arguments)); }
          catch { return false; }
        });
      };
      const policyAllowed = (task: typeof candidates[number]) => {
          const policy = state.published_effective_policies![process.id + '/' + task.id];
          const skill = task.skill_snapshots!.find(item => item.id === skillId)!;
          return !!policy && !policy.violations.length && !policy.denied_skill_ids?.includes(skillId) && (policy.allowed_skill_ids == null || policy.allowed_skill_ids.includes(skillId)) && skill.required_tools.every(tool => !policy.denied_tool_ids?.includes(tool) && (policy.allowed_tool_ids == null || policy.allowed_tool_ids.includes(tool))) && (!skill.required_tools.length || !policy.denied_actions.includes('*') && !policy.denied_actions.includes('tool.invoke'));
      };
      if (state.published_effective_policies) {
        const allowed = candidates.some(policyAllowed);
        if (!allowed) issues.push(`${stage.name}: published policy denies required skill ${skillId} or its tools, or the policy preview is unavailable.`);
        else if (candidates.some(toolReady) && !candidates.some(task => policyAllowed(task) && toolReady(task))) issues.push(`${stage.name}: no single activity has both permission and ready tools for ${skillId}.`);
      }
      if (!candidates.some(toolReady)) issues.push(`${stage.name}: required tools for ${skillId} need discovery and schema-valid synthetic requests; live CLI MCP is not yet supported.`);
    }
  }
  return issues;
}

export const saasDiscovery: FrameworkManifest = {
  id: 'saas-discovery', version: '1.0.0', name: 'SaaS opportunity discovery',
  description: 'Assess lean SaaS opportunities from direction to decision.',
  roles: [{ id: 'ceo', name: 'CEO' }, { id: 'research', name: 'Research' }, { id: 'development', name: 'Development' }, { id: 'marketing', name: 'Marketing' }],
  stages: [
    { id: 'direction', name: 'CEO direction', role_id: 'ceo', artifacts: ['Company direction'], metrics: [], skills: [], acceptance: 'The direction identifies the desired outcome.' },
    { id: 'research', name: 'Research evidence', role_id: 'research', artifacts: ['Evidence and feasible ideas'], metrics: [], skills: [], acceptance: 'Ideas distinguish sourced evidence from assumptions.' },
    { id: 'development', name: 'Development estimates', role_id: 'development', artifacts: ['Effort and cost estimates'], metrics: [], skills: [], acceptance: 'Each idea includes scope, complexity, and cost assumptions.' },
    { id: 'marketing', name: 'Campaign draft', role_id: 'marketing', artifacts: ['Draft campaigns'], metrics: [], skills: [], acceptance: 'Each candidate has an audience, channel, and test metric.' },
    { id: 'decision', name: 'CEO decision', role_id: 'ceo', artifacts: ['Decision and rationale'], metrics: [], skills: [], acceptance: 'The CEO records a decision and rationale.' },
  ],
};
