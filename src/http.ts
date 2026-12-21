import { readFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { setupHttp } from './setup-http.ts';
import { usRoot } from './amazon/us-session.ts';
import { accessProfileRoot, accessVerifier, type AccessIdentity } from './access.ts';

const allowedOrigins = new Set(['https://claude.ai', 'https://claude.com']);
const assets = new URL('../assets/', import.meta.url);
const iconFiles: Record<string, [file: string, type: string]> = {
  '/favicon.ico': ['favicon.ico', 'image/x-icon'],
  '/favicon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon.png': ['icon.png', 'image/png'],
  '/apple-touch-icon.png': ['icon.png', 'image/png'],
};

function failure(response: ServerResponse, status: number, message: string) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

export async function startHttp(createMcp: (signal: AbortSignal, setupUrl?: string, profileRoot?: string) => McpServer) {
  const host = process.env.AMAZON_MCP_HTTP_HOST ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '0.0.0.0') throw new Error('invalid_http_host');
  const teamDomain = process.env.AMAZON_MCP_ACCESS_TEAM_DOMAIN ?? '';
  const audience = process.env.AMAZON_MCP_ACCESS_AUD ?? '';
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(teamDomain)) throw new Error('invalid_access_team_domain');
  if (!/^[a-f0-9]{64}$/.test(audience)) throw new Error('invalid_access_audience');
  const verifyAccess = accessVerifier({ teamDomain, audience });
  const legacyOwner = process.env.AMAZON_MCP_LEGACY_OWNER_EMAIL;
  const userRoot = (user: AccessIdentity) => accessProfileRoot(usRoot, user, legacyOwner);

  const shutdown = new AbortController();
  const setupOrigin = process.env.AMAZON_MCP_SETUP_ORIGIN;
  const setupAudience = process.env.AMAZON_MCP_SETUP_ACCESS_AUD;
  if ((setupOrigin || setupAudience) && (
    !setupOrigin || !/^https:\/\/[a-z0-9.-]+$/.test(setupOrigin) ||
    !setupAudience || !/^[a-f0-9]{64}$/.test(setupAudience) || setupAudience === audience ||
    process.env.AMAZON_MCP_MODE !== 'us'
  )) throw new Error('invalid_setup_access_configuration');
  const setup = setupOrigin && setupAudience
    ? setupHttp(setupOrigin, accessVerifier({ teamDomain, audience: setupAudience }), shutdown.signal, userRoot)
    : undefined;

  const icons = new Map(await Promise.all(Object.entries(iconFiles).map(async ([path, [file, type]]) =>
    [path, { type, body: await readFile(new URL(file, assets)) }] as const)));

  const http = createServer(async (request, response) => {
    // Container lifecycle checks from the Cloudflare Worker. The Worker never forwards /internal paths.
    if (process.env.AMAZON_MCP_CONTAINER === '1' && request.method === 'GET') {
      if (request.url === '/internal/health') return response.writeHead(204).end();
      if (request.url === '/internal/idle') return response.writeHead(setup?.active() ? 409 : 204).end();
    }
    if (setup && (request.url === '/setup' || request.url?.startsWith('/setup/'))) {
      try {
        await setup.handle(request, response);
      } catch {
        if (!response.headersSent) failure(response, 400, 'Setup request failed');
        else response.destroy();
      }
      return;
    }
    const icon = request.method === 'GET' ? icons.get(request.url?.split('?')[0] ?? '') : undefined;
    if (icon) {
      response.writeHead(200, { 'Content-Type': icon.type, 'Cache-Control': 'public, max-age=86400' });
      return response.end(icon.body);
    }
    response.setHeader('Cache-Control', 'no-store');
    if (request.url !== '/mcp') return failure(response, 404, 'Not found');
    if (request.headers.origin && !allowedOrigins.has(request.headers.origin)) {
      return failure(response, 403, 'Origin is not allowed');
    }
    const assertion = request.headers['cf-access-jwt-assertion'];
    const user = await verifyAccess(typeof assertion === 'string' ? assertion : undefined);
    if (!user) {
      return failure(response, 401, 'Cloudflare Access sign-in required');
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      return failure(response, 405, 'Method not allowed');
    }

    const controller = new AbortController();
    const mcp = createMcp(controller.signal, setup ? setupOrigin + '/setup' : undefined, userRoot(user));
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    response.once('close', () => {
      controller.abort();
      void mcp.close().catch(() => {});
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) failure(response, 500, 'Request failed');
      else response.destroy();
    }
  });
  http.requestTimeout = 15_000;
  http.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(4318, host, resolve);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      shutdown.abort();
      http.close();
      http.closeAllConnections();
    });
  }
  console.error(`MCP listening on ${host}:4318`);
}
