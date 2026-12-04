import type { WorkspaceStore } from './store.js';
import type { executeMcpCall } from './mcp-discovery.js';

type Outcome = Awaited<ReturnType<typeof executeMcpCall>>;
type Store = Pick<WorkspaceStore, 'finishMcp'>;

/** Retain captured outcomes until their durable commit succeeds; never repeat a tool call. */
export function createMcpOutcomeRecorder(store: Store) {
  const pending = new Map<string, { token: string; outcome: Outcome }>();
  let persisting: Promise<boolean> | null = null;
  async function flush(): Promise<boolean> {
    if (persisting) { await persisting; return flush(); }
    persisting = (async () => {
      for (const [id, entry] of pending) {
        try { await store.finishMcp(id, entry.token, entry.outcome); pending.delete(id); }
        catch { return false; }
      }
      return true;
    })();
    try { return await persisting; } finally { persisting = null; }
  }
  return {
    pendingCount: () => pending.size,
    flush,
    async record(id: string, token: string, outcome: Outcome) {
      if (pending.has(id)) throw new Error('Tool outcome is already awaiting persistence.');
      pending.set(id, { token, outcome: structuredClone(outcome) });
      if (!await flush() || pending.has(id)) throw new Error('Tool outcome is awaiting persistence.');
    },
  };
}
