import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AgentTeamConfig } from '../src/shared.js';

const shortText = z.string().trim().min(1).max(4000);
const identifier = z.string().trim().min(1).max(200);
const workerSchema = z.object({ agent_id: identifier, question: shortText, input_ids: z.array(identifier).max(20), required: z.boolean() }).strict();
const planSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('finish'), output: shortText }).strict(),
  z.object({ action: z.literal('delegate'), workers: z.array(workerSchema).max(20) }).strict(),
]);

export type TeamPlan = z.infer<typeof planSchema>;
export interface TeamInput { id: string; label: string; content: string; }
export interface AdmittedTeamPlan {
  plan: TeamPlan;
  plan_hash: string;
  workers: { agent_id: string; question: string; required: boolean; inputs: TeamInput[] }[];
  calls_reserved: number;
}

/**
 * Parse untrusted leader output. Nothing in a proposed plan grants authority: the
 * caller must still check inherited policy immediately before each dispatch.
 * One planning call has already been spent; delegated plans also reserve one
 * call for synthesis so admitted workers cannot consume the leader's last call.
 */
export function admitTeamPlan(raw: string, config: AgentTeamConfig, inputs: TeamInput[], callsUsed: number, policyWorkerLimit: number): AdmittedTeamPlan {
  if (Buffer.byteLength(raw, 'utf8') > 64000) throw new Error('Leader plan exceeds 64 KB.');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('Leader plan must be a JSON object.'); }
  const parsed = planSchema.safeParse(value);
  if (!parsed.success) throw new Error('Leader plan does not match the required schema.');
  if (!Number.isSafeInteger(callsUsed) || callsUsed < 1 || !Number.isSafeInteger(policyWorkerLimit) || policyWorkerLimit < 0) throw new Error('Team allowance state is invalid.');
  if (!Number.isSafeInteger(config.max_calls) || !Number.isSafeInteger(config.max_workers) || callsUsed > config.max_calls) throw new Error('Team call allowance is exhausted.');
  const plan = parsed.data;
  const inputMap = new Map(inputs.map(input => [input.id, input]));
  if (inputMap.size !== inputs.length) throw new Error('Team input identifiers are not unique.');
  const workers: AdmittedTeamPlan['workers'] = [];
  if (plan.action === 'delegate') {
    if (plan.workers.length > Math.min(config.max_workers, policyWorkerLimit)) throw new Error('Leader proposed more workers than the inherited allowance.');
    if (callsUsed + plan.workers.length + 1 > config.max_calls) throw new Error('Team call allowance cannot cover workers and synthesis.');
    for (const worker of plan.workers) {
      if (!config.worker_agent_ids.includes(worker.agent_id) || !config.worker_snapshots?.some(agent => agent.id === worker.agent_id)) throw new Error('Leader proposed an ineligible worker.');
      if (new Set(worker.input_ids).size !== worker.input_ids.length) throw new Error('Worker input identifiers must be unique.');
      const selected = worker.input_ids.map(id => {
        const input = inputMap.get(id);
        if (!input) throw new Error('Leader selected an unavailable input.');
        return structuredClone(input);
      });
      workers.push({ agent_id: worker.agent_id, question: worker.question, required: worker.required, inputs: selected });
    }
  }
  const snapshot = structuredClone(plan);
  return { plan: snapshot, plan_hash: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'), workers, calls_reserved: workers.length + (plan.action === 'delegate' ? 1 : 0) };
}

export function teamPlanningInstructions(config: AgentTeamConfig, inputs: TeamInput[]): string {
  const workers = (config.worker_snapshots ?? []).map(agent => ({ id: agent.id, name: agent.name, role: agent.category }));
  const availableInputs = inputs.map(({ id, label }) => ({ id, label }));
  return ['Return only a JSON object. Either finish directly with {"action":"finish","output":"..."}, or delegate with {"action":"delegate","workers":[{"agent_id":"...","question":"...","input_ids":["..."],"required":true}]}.' ,
    'Choose only eligible agent IDs and supplied input IDs. Each worker receives only its selected inputs. The workspace checks permissions and may reject the plan. A worker cannot delegate further.',
    'Eligible workers: ' + JSON.stringify(workers), 'Available input IDs: ' + JSON.stringify(availableInputs),
    `Maximum workers: ${config.max_workers}; shared call allowance including this planning call and synthesis: ${config.max_calls}.`].join('\n\n');
}
