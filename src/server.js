import { createServer } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { authenticate, networkFilter } from './auth.js';
import { HubError } from './errors.js';
import { createMcpServer } from './mcp.js';

const MAX_BODY = 512 * 1024; // the largest request is a runner listing its open sessions

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HubError(413, 'request too large');
    chunks.push(chunk);
  }
  try {
    return size ? JSON.parse(Buffer.concat(chunks)) : {};
  } catch {
    throw new HubError(400, 'invalid JSON');
  }
}

function reply(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

/** A hub bound to one authenticated client: the shape the MCP tools and the REST client share. */
export function bind(hub, client) {
  return (operation, args, signal) => hub.call(client, operation, args, signal);
}

export function createHubServer({ hub, dataDir, allowCidrs, log = console.log }) {
  const allowed = networkFilter(allowCidrs);

  return createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://hub');
    const abort = new AbortController();
    response.on('close', () => abort.abort());
    let client;
    // Logs carry method, route, client and status only: no bodies, no headers, no query strings.
    response.on('finish', () => {
      if (pathname !== '/health') log(`${request.method} ${pathname} client=${client?.name ?? '-'} status=${response.statusCode}`);
    });

    try {
      if (!allowed(request.socket.remoteAddress)) throw new HubError(403, 'network not allowed');
      if (pathname === '/health') return reply(response, 200, { ok: true });
      // Browsers are not clients of this API; refusing Origin also stops DNS rebinding.
      if (request.headers.origin) throw new HubError(403, 'browser requests are not accepted');
      client = authenticate(dataDir, request.headers.authorization);
      if (!client) throw new HubError(401, 'missing or unknown token');
      const backend = bind(hub, client);

      if (pathname === '/mcp') {
        if (request.method !== 'POST') throw new HubError(405, 'use POST');
        const body = await readJson(request);
        const server = createMcpServer(client.roles, backend);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        response.on('close', () => server.close());
        await server.connect(transport);
        return await transport.handleRequest(request, response, body);
      }

      if (request.method !== 'POST') throw new HubError(405, 'use POST');
      const operation = /^\/v1\/([a-z_]+)$/.exec(pathname)?.[1];
      if (!operation) throw new HubError(404, 'not found');
      return reply(response, 200, await backend(operation, await readJson(request), abort.signal));
    } catch (error) {
      const status = error instanceof HubError ? error.status : 500;
      if (status === 500) log(`error ${error.name}`);
      if (!response.headersSent) reply(response, status, { error: status === 500 ? 'internal error' : error.message });
    }
  });
}
