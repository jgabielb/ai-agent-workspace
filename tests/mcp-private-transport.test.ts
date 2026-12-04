import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { openPrivateMcpTransport } from '../server/mcp-private-transport.js';

test('private MCP endpoint requires its bearer, rejects browser origins and closes cleanly', async () => {
  const server = new Server({ name: 'private-test', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'harmless', inputSchema: { type: 'object' } }] }));
  const endpoint = await openPrivateMcpTransport(server);
  assert.match(endpoint.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.equal((await fetch(endpoint.url, { method: 'POST' })).status, 403);
  assert.equal((await fetch(endpoint.url, { method: 'POST', headers: { authorization: 'Bearer wrong' } })).status, 403);
  assert.equal((await fetch(endpoint.url, { method: 'POST', headers: { authorization: 'Bearer ' + endpoint.bearer, origin: 'http://localhost' } })).status, 403);
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: { authorization: 'Bearer ' + endpoint.bearer } } });
  try {
    await client.connect(transport);
    assert.equal((await client.listTools()).tools[0].name, 'harmless');
    await client.close();
  } finally { await endpoint.close(); }
  await assert.rejects(fetch(endpoint.url));
  await endpoint.close();
});
