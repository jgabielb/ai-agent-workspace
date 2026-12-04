import { PGlite } from '@electric-sql/pglite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { applyCommand, snapshot, tick, claimCliInvocation, completeCliInvocation, recoverCliInvocations, claimMcpCall, cancelPreparedMcpCall, finishMcpCall, recoverMcpCalls } from './engine.js';
import { seedState } from './seed.js';
import { ensureCliConfiguration } from './cli-config.js';
import { WindowsNodeFS } from './windows-nodefs.js';
import type { State, LocalCommand, CommandResponse, CostEntry, AuditEvent, CliResultRecord, CliRunnerKind, CliRunnerStatus, McpTool } from '../src/shared.js';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}

export async function createStore(dataDir: string = 'memory://') {
  if (dataDir !== 'memory://') await mkdir(dirname(dataDir), { recursive: true });
  const db = process.platform === 'win32' && dataDir !== 'memory://'
    ? new PGlite({ fs: new WindowsNodeFS(dataDir) }) : new PGlite(dataDir);
  await db.waitReady;
  await db.exec(`
    CREATE TABLE IF NOT EXISTS local_workspace (
      id TEXT PRIMARY KEY, revision BIGINT NOT NULL, document JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS local_commands (
      id UUID PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL, result JSONB NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS local_cost_entries (
      id UUID PRIMARY KEY, invocation_id TEXT NOT NULL UNIQUE,
      amount_usd NUMERIC(38,18) NOT NULL, accounting_mode TEXT NOT NULL CHECK (accounting_mode = 'simulated'),
      payload JSONB NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS local_events (
      id TEXT PRIMARY KEY, sequence BIGINT NOT NULL UNIQUE,
      payload JSONB NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS local_cli_results (
      id UUID PRIMARY KEY, invocation_id TEXT NOT NULL UNIQUE,
      accounting_mode TEXT NOT NULL CHECK (accounting_mode = 'cli_test'),
      cost_estimate_usd NUMERIC(38,18), payload JSONB NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE OR REPLACE FUNCTION local_immutable_fact() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'Local audit, command, and cost facts are append-only'; END;
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS immutable_local_cost ON local_cost_entries;
    CREATE TRIGGER immutable_local_cost BEFORE UPDATE OR DELETE ON local_cost_entries FOR EACH ROW EXECUTE FUNCTION local_immutable_fact();
    DROP TRIGGER IF EXISTS immutable_local_events ON local_events;
    CREATE TRIGGER immutable_local_events BEFORE UPDATE OR DELETE ON local_events FOR EACH ROW EXECUTE FUNCTION local_immutable_fact();
    DROP TRIGGER IF EXISTS immutable_local_commands ON local_commands;
    CREATE TRIGGER immutable_local_commands BEFORE UPDATE OR DELETE ON local_commands FOR EACH ROW EXECUTE FUNCTION local_immutable_fact();
    DROP TRIGGER IF EXISTS immutable_local_cli_results ON local_cli_results;
    CREATE TRIGGER immutable_local_cli_results BEFORE UPDATE OR DELETE ON local_cli_results FOR EACH ROW EXECUTE FUNCTION local_immutable_fact();
  `);
  const initial = seedState();
  await db.query('INSERT INTO local_workspace(id,revision,document) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [initial.workspace.id, initial.revision, JSON.stringify(initial)]);

  async function load(tx: Pick<PGlite, 'query'>, lock = false): Promise<State> {
    const rows = await tx.query<{ document: State }>('SELECT document FROM local_workspace WHERE id=$1' + (lock ? ' FOR UPDATE' : ''), [initial.workspace.id]);
    const state = structuredClone(rows.rows[0].document);
    const costs = await tx.query<{ payload: CostEntry }>('SELECT payload FROM local_cost_entries ORDER BY recorded_at,id');
    const events = await tx.query<{ payload: AuditEvent }>('SELECT payload FROM local_events ORDER BY sequence');
    const cliResults = await tx.query<{ payload: CliResultRecord }>('SELECT payload FROM local_cli_results ORDER BY recorded_at,id');
    state.ledger = costs.rows.map(r => r.payload);
    state.events = events.rows.map(r => r.payload);
    state.cli_results = cliResults.rows.map(r => r.payload);
    state.effective_policies = {};
    return ensureCliConfiguration(state);
  }

  async function save(tx: Pick<PGlite, 'query'>, state: State, previous: State) {
    const originalCosts = new Map(previous.ledger.map(entry => [entry.id, canonical(entry)]));
    const originalEvents = new Map(previous.events.map(event => [event.id, canonical(event)]));
    const originalCliResults = new Map((previous.cli_results ?? []).map(result => [result.id, canonical(result)]));
    for (const entry of previous.ledger) if (!state.ledger.some(e => e.id === entry.id && canonical(e) === originalCosts.get(entry.id))) throw new Error('An immutable cost fact was changed');
    for (const event of previous.events) if (!state.events.some(e => e.id === event.id && canonical(e) === originalEvents.get(event.id))) throw new Error('An immutable event was changed');
    for (const result of previous.cli_results ?? []) if (!(state.cli_results ?? []).some(r => r.id === result.id && canonical(r) === originalCliResults.get(result.id))) throw new Error('An immutable CLI result was changed');
    for (const entry of state.ledger) {
      if (originalCosts.has(entry.id)) continue;
      await tx.query('INSERT INTO local_cost_entries(id,invocation_id,amount_usd,accounting_mode,payload) VALUES($1,$2,$3,$4,$5)', [entry.id, entry.invocation_id, entry.amount_usd, 'simulated', JSON.stringify(entry)]);
    }
    for (const event of state.events) {
      if (originalEvents.has(event.id)) continue;
      await tx.query('INSERT INTO local_events(id,sequence,payload) VALUES($1,$2,$3)', [event.id, event.sequence, JSON.stringify(event)]);
    }
    for (const result of state.cli_results ?? []) {
      if (originalCliResults.has(result.id)) continue;
      await tx.query('INSERT INTO local_cli_results(id,invocation_id,accounting_mode,cost_estimate_usd,payload) VALUES($1,$2,$3,$4,$5)',
        [result.id, result.invocation_id, 'cli_test', result.cost_estimate_usd, JSON.stringify(result)]);
    }
    state.revision = previous.revision + 1;
    const persisted = { ...state, ledger: [], events: [], cli_results: [], effective_policies: {} };
    await tx.query('UPDATE local_workspace SET revision=$1,document=$2 WHERE id=$3', [state.revision, JSON.stringify(persisted), state.workspace.id]);
  }

  return {
    db,
    async getState(): Promise<State> {
      return db.transaction(async tx => snapshot(await load(tx)));
    },
    async execute(command: LocalCommand): Promise<CommandResponse> {
      return db.transaction(async tx => {
        const state = await load(tx, true);
        const requestHash = createHash('sha256').update(canonical({ type: command.type, payload: command.payload, expected_revision: command.expected_revision ?? null })).digest('hex');
        const duplicate = await tx.query<{ request_hash: string; result: CommandResponse['result'] }>('SELECT request_hash,result FROM local_commands WHERE idempotency_key=$1', [command.idempotency_key]);
        if (duplicate.rows.length) {
          if (duplicate.rows[0].request_hash !== requestHash) {
            const error = new Error('This idempotency key was already used for a different command.') as Error & { statusCode: number; code: string };
            error.statusCode = 409; error.code = 'IDEMPOTENCY_CONFLICT'; throw error;
          }
          return { state: snapshot(state), result: { ...duplicate.rows[0].result, replayed: true } };
        }
        const previous = structuredClone(state);
        const applied = applyCommand(state, command);
        const result = { ...applied.result, id: applied.result.id || randomUUID() };
        if (applied.changed) await save(tx, state, previous);
        await tx.query('INSERT INTO local_commands(id,idempotency_key,request_hash,result) VALUES($1,$2,$3,$4)', [randomUUID(), command.idempotency_key, requestHash, JSON.stringify(result)]);
        return { state: snapshot(state), result };
      });
    },
    async advance(now = new Date()): Promise<boolean> {
      return db.transaction(async tx => {
        const state = await load(tx, true);
        const previous = structuredClone(state);
        const changed = tick(state, now);
        if (changed) await save(tx, state, previous);
        return changed;
      });
    },
    async claimCli(instanceId: string, readyRunners: CliRunnerKind[], now = new Date()) {
      return db.transaction(async tx => {
        const state = await load(tx, true); const previous = structuredClone(state);
        const request = claimCliInvocation(state, instanceId, readyRunners, now);
        if (canonical(state) !== canonical(previous)) await save(tx, state, previous);
        return request;
      });
    },
    async completeCli(result: CliResultRecord, now = new Date()) {
      return db.transaction(async tx => {
        const state = await load(tx, true); const previous = structuredClone(state);
        const changed = completeCliInvocation(state, result, now);
        if (changed) await save(tx, state, previous);
        return changed;
      });
    },
    async recoverCli(instanceId: string, now = new Date()) {
      return db.transaction(async tx => {
        const state = await load(tx, true); const previous = structuredClone(state);
        const changed = recoverCliInvocations(state, instanceId, now);
        if (changed) await save(tx, state, previous);
        return changed;
      });
    },
    async cancelPreparedMcp(id: string) {
      return db.transaction(async tx => {
        const state = await load(tx, true); const previous = structuredClone(state);
        if (cancelPreparedMcpCall(state, id)) await save(tx, state, previous);
      });
    },
    async claimMcp(id: string) {
      return db.transaction(async tx => {
        const state = await load(tx, true); const previous = structuredClone(state);
        const request = claimMcpCall(state, id);
        await save(tx, state, previous); return request;
      });
    },
    async finishMcp(id: string, token: string, result: { status: 'succeeded' | 'failed' | 'reconciling'; result?: unknown; error?: string }) {
      return db.transaction(async tx => {
        const state = await load(tx, true); const previous = structuredClone(state);
        if (finishMcpCall(state, id, token, result)) await save(tx, state, previous); return snapshot(state);
      });
    },
    async recoverMcp() {
      return db.transaction(async tx => {
        const state = await load(tx, true); const previous = structuredClone(state);
        if (recoverMcpCalls(state)) await save(tx, state, previous);
      });
    },
    async updateCliStatuses(statuses: CliRunnerStatus[]) {
      return db.transaction(async tx => {
        const state = await load(tx, true); const previous = structuredClone(state);
        state.cli!.runner_statuses = structuredClone(statuses);
        state.events.push({ id: randomUUID(), sequence: (state.events.at(-1)?.sequence ?? 0) + 1,
          type: 'cli.readiness_refreshed', message: 'Refreshed installed CLI availability and authentication status; no generation was requested.',
          run_id: null, task_run_id: null, recorded_at: new Date().toISOString() });
        await save(tx, state, previous); return snapshot(state);
      });
    },
    async recordMcpDiscovery(id: string, revision: number, result: { identity: { name: string; version: string }; tools: McpTool[] }) {
      return db.transaction(async tx => {
        const state = await load(tx, true); const previous = structuredClone(state);
        const server = state.mcp_servers?.find(item => item.id === id);
        if (!server || server.revision !== revision) throw Object.assign(new Error('MCP configuration changed during discovery. Retry.'), { statusCode: 409, code: 'REVISION_CONFLICT' });
        const oldTools = server.tools ?? [];
        const added = result.tools.filter(tool => !oldTools.some(old => old.name === tool.name)).map(tool => tool.name);
        const removed = oldTools.filter(old => !result.tools.some(tool => tool.name === old.name)).map(tool => tool.name);
        const changed = result.tools.filter(tool => oldTools.some(old => old.name === tool.name && (old.schema_hash !== tool.schema_hash || old.description !== tool.description))).map(tool => tool.name);
        server.tools = structuredClone(result.tools); server.server_identity = structuredClone(result.identity);
        server.discovered_at = new Date().toISOString(); server.tool_changes = { added, removed, changed }; server.revision++;
        state.events.push({ id: randomUUID(), sequence: (state.events.at(-1)?.sequence ?? 0) + 1, type: 'mcp.discovered', message: 'Discovered tools from ' + server.name + '.', run_id: null, task_run_id: null, recorded_at: server.discovered_at });
        await save(tx, state, previous); return snapshot(state);
      });
    },
    async close() { await db.close(); },
  };
}
export type WorkspaceStore = Awaited<ReturnType<typeof createStore>>;
