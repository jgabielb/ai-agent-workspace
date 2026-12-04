import { processContentHash } from './engine.js';
import { emptyConstraints, type State, type ProcessDefinition, type ProcessVersion, type TaskSpec } from '../src/shared.js';

export function seedState(): State {
  const now = new Date().toISOString();
  const task = (id: string, name: string, kind: TaskSpec['kind'], x: number, agent_id: string | null, instructions: string): TaskSpec => ({
    id, name, kind, description: instructions, instructions, agent_id,
    model_id: kind === 'agent' ? (agent_id === 'agent-research' ? 'sim-economy' : 'sim-balanced') : null,
    constraints: { ...emptyConstraints(), require_approval: kind === 'integration' },
    position: { x, y: 140 }, allow_dynamic_spawn: false,
  });
  const process: ProcessDefinition = {
    id: 'process-research', name: 'Explore a product idea',
    description: 'Research an idea, develop a recommendation, and review the result before finalizing it.',
    project_id: 'project-discovery', revision: 1, published_version: 1, versions: [], updated_at: now,
    constraints: { ...emptyConstraints(), budget_usd: '5.00', max_dynamic_tasks: 3 },
    tasks: [
      task('task-research', 'Gather evidence', 'agent', 40, 'agent-research', 'Identify the problem, potential users, assumptions, and research questions. Distinguish evidence from assumptions.'),
      task('task-analysis', 'Develop a recommendation', 'agent', 360, 'agent-analysis', 'Use the preceding findings to propose a focused first experiment. Include uncertainties and a concrete next action.'),
      task('task-finalize', 'Finalize the brief', 'integration', 680, null, 'Save the reviewed brief as the final artifact for this run.'),
    ],
    edges: [
      { id: 'edge-research-analysis', source: 'task-research', target: 'task-analysis' },
      { id: 'edge-analysis-finalize', source: 'task-analysis', target: 'task-finalize' },
    ],
  };
  const version: ProcessVersion = {
    version: 1, name: process.name, description: process.description, project_id: process.project_id,
    tasks: structuredClone(process.tasks), edges: structuredClone(process.edges), constraints: structuredClone(process.constraints),
    published_at: now, content_hash: '',
  };
  process.versions.push(version);
  const state: State = {
    schema_version: 1, revision: 1,
    workspace: { id: 'personal-workspace', name: 'Personal workspace', owner: 'You' },
    scopes: [
      { id: 'scope-workspace', name: 'Personal workspace', kind: 'workspace', parent_id: null, revision: 1,
        constraints: { ...emptyConstraints(), allowed_model_ids: ['sim-economy', 'sim-balanced', 'sim-reasoning'], max_output_tokens: 1200, budget_usd: '25.00', max_dynamic_tasks: 5 } },
      { id: 'scope-research', name: 'Strategy & research', kind: 'org_unit', parent_id: 'scope-workspace', revision: 1,
        constraints: emptyConstraints() },
      { id: 'scope-discovery', name: 'Product discovery', kind: 'project', parent_id: 'scope-research', revision: 1,
        constraints: { ...emptyConstraints(), max_output_tokens: 800, budget_usd: '10.00', max_dynamic_tasks: 3 } },
    ],
    projects: [{ id: 'project-discovery', name: 'Product discovery', scope_id: 'scope-discovery', description: 'Develop and test promising product concepts.' }],
    agents: [
      { id: 'agent-research', name: 'Researcher', category: 'Research', description: 'Frames questions and organizes evidence.', instructions: 'Be explicit about assumptions and unanswered questions.', model_id: 'sim-economy', scope_id: 'scope-research', constraints: emptyConstraints(), revision: 1 },
      { id: 'agent-analysis', name: 'Analyst', category: 'Strategy', description: 'Turns findings into practical recommendations.', instructions: 'Prioritize testable recommendations and make uncertainty visible.', model_id: 'sim-balanced', scope_id: 'scope-research', constraints: emptyConstraints(), revision: 1 },
    ],
    models: [
      { id: 'sim-economy', name: 'Economy', vendor: 'Local simulator', mode: 'simulated', input_per_million_usd: '0.25', output_per_million_usd: '1.00', cached_input_per_million_usd: '0.05', description: 'A synthetic route for extraction and routine work.' },
      { id: 'sim-balanced', name: 'Balanced', vendor: 'Local simulator', mode: 'simulated', input_per_million_usd: '1.00', output_per_million_usd: '4.00', cached_input_per_million_usd: '0.10', description: 'A synthetic route for analysis and drafting.' },
      { id: 'sim-reasoning', name: 'Reasoning', vendor: 'Local simulator', mode: 'simulated', input_per_million_usd: '3.00', output_per_million_usd: '12.00', cached_input_per_million_usd: '0.30', description: 'A synthetic route for more expensive reasoning work.' },
    ],
    vendors: [
      ['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['google', 'Google'], ['xai', 'xAI / SpaceXAI'],
      ['microsoft', 'Microsoft'], ['aws', 'Amazon AWS'], ['meta', 'Meta'], ['mistral', 'Mistral'], ['perplexity', 'Perplexity'],
    ].map(([id, name]) => ({ id, name, status: 'catalog_only' as const })),
    processes: [process], runs: [], ledger: [], events: [], effective_policies: {},
  };
  for (const published of process.versions) {
    for (const spec of published.tasks) {
      const agent = state.agents.find(item => item.id === spec.agent_id);
      if (agent) spec.agent_snapshot = structuredClone(agent);
    }
    published.content_hash = processContentHash(published);
  }
  return state;
}
