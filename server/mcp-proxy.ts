import { createHash, randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { WorkspaceStore } from './store.js';
import { runtimePolicy } from './engine.js';
import { executeMcpCall } from './mcp-discovery.js';
import { createMcpOutcomeRecorder } from './mcp-outcome-recorder.js';

type ProxyStore = Pick<WorkspaceStore, 'getState' | 'execute' | 'claimMcp' | 'cancelPreparedMcp' | 'finishMcp'>;
type Owner = { run_id: string; task_run_id: string; invocation_id: string; dispatch_token: string };
const proxyName = (id: string) => 'tool_' + createHash('sha256').update(id).digest('hex');

/** One MCP server per claimed invocation. The transport must remain private to that invocation. */
export function createWorkspaceMcpProxy(store: ProxyStore, owner: Owner, recorder = createMcpOutcomeRecorder(store)) {
  const server = new Server({ name: 'agent-workspace-proxy', version: '1.0.0' }, { capabilities: { tools: {} } });
  async function permitted() {
    const state = await store.getState();
    const run = state.runs.find(item => item.id === owner.run_id);
    const task = run?.tasks.find(item => item.id === owner.task_run_id);
    const invocation = task?.attempts.flatMap(attempt => attempt.invocations).find(item => item.id === owner.invocation_id);
    if (!run || !task || task.status !== 'running' || run.stop_intent || ['paused', 'pause_requested', 'cancel_requested', 'reconciling', 'failed', 'cancelled', 'succeeded'].includes(run.status) || !invocation?.runner_kind || !['dispatching', 'running'].includes(invocation.status) || invocation.dispatch_token !== owner.dispatch_token) throw new Error('The owning invocation is no longer active.');
    const policy = runtimePolicy(state, run, structuredClone(task));
    if (policy.violations.length || policy.denied_actions.includes('*') || policy.denied_actions.includes('tool.invoke')) return [];
    return (task.mcp_tool_snapshots ?? []).filter(item => task.spec.skill_snapshots?.some(skill => skill.required_tools.includes(item.tool_id)) && !policy.denied_tool_ids?.includes(item.tool_id) && (policy.allowed_tool_ids == null || policy.allowed_tool_ids.includes(item.tool_id)));
  }
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: (await permitted()).map(item => ({ name: proxyName(item.tool_id), description: item.tool_id + ': ' + item.tool.description, inputSchema: item.tool.input_schema as { type: 'object'; [key: string]: unknown } })) }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    let callId: string | undefined;
    let dispatched = false;
    try {
      const tool = (await permitted()).find(item => proxyName(item.tool_id) === request.params.name);
      if (!tool) throw new Error('Tool is unavailable under the current policy.');
      const prepared = await store.execute({ type: 'mcp.call.prepare', idempotency_key: randomUUID(), payload: { run_id: owner.run_id, task_run_id: owner.task_run_id, owner_invocation_id: owner.invocation_id, owner_dispatch_token: owner.dispatch_token, server_id: tool.server_id, tool_name: tool.tool.name, arguments: request.params.arguments ?? {} } });
      callId = prepared.result.id;
      let claimed: Awaited<ReturnType<ProxyStore['claimMcp']>>;
      try { claimed = await store.claimMcp(callId); }
      catch (error) { await store.cancelPreparedMcp(callId); throw error; }
      dispatched = true;
      const outcome = await executeMcpCall(claimed.server, claimed.call);
      await recorder.record(callId, claimed.call.dispatch_token!, outcome);
      if (outcome.status !== 'succeeded') throw new Error(outcome.status === 'reconciling' ? 'The tool outcome is uncertain and requires review.' : 'The tool call failed.');
      return outcome.result as { content: { type: 'text'; text: string }[] };
    } catch (error) {
      const unresolved = (error as { code?: string }).code === 'MCP_OUTCOME_UNRESOLVED';
      return { isError: true, content: [{ type: 'text' as const, text: dispatched || unresolved ? 'A tool action may have occurred or is awaiting reconciliation. Do not repeat it; check the run trace.' : 'The tool request was not dispatched. Check the run trace and current permissions.' }] };
    }
  });
  return server;
}
