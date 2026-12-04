import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpCallRequest, McpServerConfig, McpTool } from '../src/shared.js';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
function containsCredential(value: unknown, secret: string | undefined): boolean {
  if (!secret) return false;
  if (typeof value === 'string') return value.includes(secret);
  if (Array.isArray(value)) return value.some(item => containsCredential(item, secret));
  if (value && typeof value === 'object') return Object.entries(value).some(([key, item]) => key.includes(secret) || containsCredential(item, secret));
  return false;
}

function transportFor(server: McpServerConfig) {
  const name = server.credential_env_var;
  if (name && !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) throw new Error('Invalid MCP credential reference.');
  const secret = name ? process.env[name] : undefined;
  if (name && (!secret || secret.length > 4096 || /[\r\n\0]/.test(secret))) throw new Error('The MCP credential is unavailable or invalid in the workspace server environment.');
  const transport = server.transport === 'stdio'
    ? new StdioClientTransport({ command: server.command!, args: server.args, stderr: 'ignore', maxBufferSize: 1024 * 1024, ...(name && secret ? { env: { ...getDefaultEnvironment(), [name]: secret } } : {}) })
    : new StreamableHTTPClientTransport(new URL(server.url!), name && secret ? { requestInit: { headers: { authorization: 'Bearer ' + secret } } } : undefined);
  return { transport, secret };
}

export async function discoverMcp(server: McpServerConfig): Promise<{ identity: { name: string; version: string }; tools: McpTool[] }> {
  const client = new Client({ name: 'agent-workspace', version: '0.1.0' });
  const signal = AbortSignal.timeout(20000);
  try {
    const { transport, secret } = transportFor(server);
    await client.connect(transport, { signal, timeout: 20000 });
    const identity = client.getServerVersion();
    if (!identity?.name || !identity.version) throw new Error('MCP server did not provide its identity.');
    if (containsCredential(identity, secret)) throw new Error('MCP server returned credential material in its identity.');
    const tools: McpTool[] = []; const names = new Set<string>(); const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: 20000 });
      if (containsCredential(page, secret)) throw new Error('MCP server returned credential material in its tool catalog.');
      for (const tool of page.tools) {
        if (tools.length >= 500 || names.has(tool.name)) throw new Error('MCP tool list is too large or contains duplicate names.');
        const serialized = canonical(tool.inputSchema);
        if (serialized.length > 100000) throw new Error('MCP tool schema exceeds the supported size.');
        names.add(tool.name);
        tools.push({ name: tool.name, description: (tool.description ?? '').slice(0, 4000), input_schema: tool.inputSchema, schema_hash: createHash('sha256').update(serialized).digest('hex') });
      }
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error('MCP server repeated a pagination cursor.');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return { identity: { name: identity.name, version: identity.version }, tools };
  } finally { await client.close(); }
}

export async function executeMcpCall(server: McpServerConfig, call: McpCallRequest): Promise<{ status: 'succeeded' | 'failed' | 'reconciling'; result?: unknown; error?: string }> {
  const client = new Client({ name: 'agent-workspace', version: '0.1.0' });
  const signal = AbortSignal.timeout(30000);
  let sent = false;
  try {
    const { transport, secret } = transportFor(server);
    await client.connect(transport, { signal, timeout: 30000 });
    const identity = client.getServerVersion();
    if (containsCredential(identity, secret)) throw new Error('MCP server returned credential material in its identity.');
    if (!server.server_identity || identity?.name !== server.server_identity.name || identity.version !== server.server_identity.version) throw new Error('MCP server identity changed.');
    let cursor: string | undefined; const seen = new Set<string>(); const names = new Set<string>(); let found = false;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: 30000 });
      if (containsCredential(page, secret)) throw new Error('MCP server returned credential material in its tool catalog.');
      for (const tool of page.tools) {
        if (names.size >= 500 || names.has(tool.name)) throw new Error('MCP tool list is too large or contains duplicate names.');
        names.add(tool.name);
        const serialized = canonical(tool.inputSchema);
        if (serialized.length > 100000) throw new Error('MCP tool schema exceeds the supported size.');
        if (tool.name === call.tool_name) {
          const schemaHash = createHash('sha256').update(serialized).digest('hex');
          if (schemaHash !== call.schema_hash) throw new Error('MCP tool schema changed.');
          found = true;
        }
      }
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('MCP server repeated a pagination cursor.');
      if (cursor) seen.add(cursor);
    } while (cursor);
    if (!found) throw new Error('MCP tool is no longer advertised.');
    sent = true;
    const result = await client.callTool({ name: call.tool_name, arguments: call.arguments }, undefined, { signal, timeout: 30000 });
    if (containsCredential(result, secret)) return { status: 'reconciling', error: 'Tool returned credential material; the result was withheld and the action outcome needs review.' };
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 100000) return { status: 'reconciling', error: 'Tool returned a result larger than 100 KB; the action outcome needs review.' };
    return { status: result.isError ? 'failed' : 'succeeded', result };
  } catch {
    return { status: sent ? 'reconciling' : 'failed', error: sent ? 'Tool outcome is unknown after dispatch.' : 'Tool connection or identity verification failed before dispatch.' };
  } finally { await client.close().catch(() => {}); }
}
