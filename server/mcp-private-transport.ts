import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

/** A private, invocation-scoped loopback endpoint. The bearer must never enter URLs or persisted state. */
export async function openPrivateMcpTransport(server: McpServer) {
  const secret = randomBytes(32).toString('base64url');
  const expected = Buffer.from('Bearer ' + secret);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await server.connect(transport);
  const http = createServer((request, response) => {
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (request.url !== '/mcp' || request.headers.origin || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      response.writeHead(403, { 'Cache-Control': 'no-store' }).end(); return;
    }
    const length = request.headers['content-length'];
    if (request.method === 'POST' && !length) { response.writeHead(411).end(); return; }
    if (length && (!/^\d+$/.test(length) || Number(length) > 128000)) { response.writeHead(413).end(); return; }
    response.setHeader('Cache-Control', 'no-store');
    void transport.handleRequest(request, response).catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
  });
  try {
    await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(0, '127.0.0.1', resolve); });
  } catch (error) { await server.close(); throw error; }
  const address = http.address();
  if (!address || typeof address === 'string') { await server.close(); http.close(); throw new Error('Loopback MCP endpoint could not be opened.'); }
  let closed = false;
  return {
    url: `http://127.0.0.1:${address.port}/mcp`, bearer: secret,
    async close() {
      if (closed) return; closed = true;
      await server.close(); http.closeAllConnections();
      await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    },
  };
}
