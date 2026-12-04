import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import test from 'node:test';
import { discoverMcp, executeMcpCall } from '../server/mcp-discovery.js';
import { createStore } from '../server/store.js';
import { createServer } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

test('local MCP discovery captures tool schema and records changes transactionally', async () => {
  const store = await createStore();
  try {
    const created = await store.execute({ type: 'mcp.server.save', idempotency_key: randomUUID(), payload: { name: 'Test MCP', transport: 'stdio', command: process.execPath, args: [resolve('tests/fixtures/mcp-discovery-server.mjs')] } });
    const server = created.state.mcp_servers![0];
    const found = await discoverMcp(server);
    assert.equal(found.identity.name, 'test-catalog');
    assert.equal(found.tools[0].name, 'lookup');
    assert.equal(found.tools[0].input_schema.type, 'object');
    const saved = await store.recordMcpDiscovery(server.id, server.revision, found);
    assert.deepEqual(saved.mcp_servers![0].tool_changes?.added, ['lookup']);
    await assert.rejects(store.recordMcpDiscovery(server.id, server.revision, found));
    const updated = await store.recordMcpDiscovery(server.id, saved.mcp_servers![0].revision, { ...found, tools: [{ ...found.tools[0], schema_hash: 'changed' }] });
    assert.deepEqual(updated.mcp_servers![0].tool_changes?.changed, ['lookup']);
  } finally { await store.close(); }
});

test('streamable HTTP discovery lists tools from a local MCP server', async () => {
  const http = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    const server = new Server({ name: 'http-catalog', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'inspect', inputSchema: { type: 'object', properties: {} } }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    response.on('close', () => { void transport.close(); void server.close(); });
    await transport.handleRequest(request, response);
  });
  await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(0, '127.0.0.1', resolve); });
  try {
    const address = http.address(); assert.ok(address && typeof address !== 'string');
    const result = await discoverMcp({ id: 'http', name: 'HTTP test', revision: 1, transport: 'http', url: `http://127.0.0.1:${address.port}/mcp` });
    assert.equal(result.identity.name, 'http-catalog');
    assert.equal(result.tools[0].name, 'inspect');
  } finally { await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve())); }
});

test('MCP credentials resolve from server environment for stdio and HTTP without storing values', async () => {
  const key = 'WORKSPACE_MCP_TEST_CREDENTIAL'; const previous = process.env[key];
  process.env[key] = 'fixture-secret-value';
  const http = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer fixture-secret-value') { response.writeHead(401).end(); return; }
    const server = new Server({ name: 'authenticated-http', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'inspect', inputSchema: { type: 'object', properties: {} } }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport); response.on('close', () => { void transport.close(); void server.close(); });
    await transport.handleRequest(request, response);
  });
  await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(0, '127.0.0.1', resolve); });
  const store = await createStore();
  try {
    const address = http.address(); assert.ok(address && typeof address !== 'string');
    const created = await store.execute({ type: 'mcp.server.save', idempotency_key: randomUUID(), payload: { name: 'Authenticated', transport: 'http', url: `http://127.0.0.1:${address.port}/mcp`, credential_env_var: key } });
    const configured = created.state.mcp_servers![0];
    assert.equal(configured.credential_env_var, key); assert.doesNotMatch(JSON.stringify(created.state), /fixture-secret-value/);
    assert.equal((await discoverMcp(configured)).tools[0].name, 'inspect');
    const local = { id: 'stdio', name: 'Stdio', revision: 1, transport: 'stdio' as const, command: process.execPath, args: [resolve('tests/fixtures/mcp-discovery-server.mjs'), '--require-credential'], credential_env_var: key };
    const localDiscovery = await discoverMcp(local); assert.equal(localDiscovery.tools[0].name, 'lookup');
    const call = { id: 'fixture', run_id: 'run', task_run_id: 'task', server_id: local.id, server_revision: 1, tool_name: 'lookup', tool_id: 'stdio/lookup', schema_hash: localDiscovery.tools[0].schema_hash, arguments: { query: 'hello' }, status: 'dispatching' as const, created_at: new Date().toISOString() };
    assert.equal((await executeMcpCall({ ...local, server_identity: localDiscovery.identity, tools: localDiscovery.tools }, call)).status, 'succeeded');
    const echoing = { ...local, args: [...local.args, '--echo-result-credential'], server_identity: localDiscovery.identity, tools: localDiscovery.tools };
    const withheld = await executeMcpCall(echoing, call);
    assert.equal(withheld.status, 'reconciling'); assert.doesNotMatch(JSON.stringify(withheld), /fixture-secret-value/);
    await assert.rejects(() => discoverMcp({ ...local, args: [...local.args, '--echo-catalog-credential'] }), /credential material/);
    delete process.env[key];
    await assert.rejects(() => discoverMcp(local), /credential is unavailable/);
    await assert.rejects(() => store.execute({ type: 'mcp.server.save', idempotency_key: randomUUID(), payload: { name: 'Invalid', transport: 'http', url: 'http://127.0.0.1/mcp', credential_env_var: 'bad=value' } }), /environment variable name/);
  } finally {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    await store.close(); await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
  }
});
