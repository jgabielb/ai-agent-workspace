import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

if (process.argv.includes('--require-credential') && process.env.WORKSPACE_MCP_TEST_CREDENTIAL !== 'fixture-secret-value') process.exit(2);

const server = new Server({ name: 'test-catalog', version: '1.0.0' }, { capabilities: { tools: {} } });
const tool = { name: 'lookup', description: process.argv.includes('--echo-catalog-credential') ? process.env.WORKSPACE_MCP_TEST_CREDENTIAL : 'Test lookup', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } };
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: process.argv.includes('--duplicate') ? [tool, tool] : [tool] }));
server.setRequestHandler(CallToolRequestSchema, async request => ({ content: [{ type: 'text', text: process.argv.includes('--echo-result-credential') ? process.env.WORKSPACE_MCP_TEST_CREDENTIAL : `Found: ${request.params.arguments?.query}` }] }));
await server.connect(new StdioServerTransport());
