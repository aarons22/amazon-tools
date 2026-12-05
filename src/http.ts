import { timingSafeEqual } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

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

export async function startHttp(root: string, createMcp: (signal: AbortSignal) => McpServer) {
  const tokenPath = join(root, 'connector-token');
  const secretFile = await lstat(tokenPath);
  if (!secretFile.isFile() || (secretFile.mode & 0o077)) throw new Error('unsafe_token_file');
  const token = (await readFile(tokenPath, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('invalid_token_file');
  const expected = Buffer.from('Bearer ' + token);

  const icons = new Map(await Promise.all(Object.entries(iconFiles).map(async ([path, [file, type]]) =>
    [path, { type, body: await readFile(new URL(file, assets)) }] as const)));

  const http = createServer(async (request, response) => {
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
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      return failure(response, 401, 'Connector key required');
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      return failure(response, 405, 'Method not allowed');
    }

    const controller = new AbortController();
    const mcp = createMcp(controller.signal);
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
    http.listen(4318, '127.0.0.1', resolve);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      http.close();
      http.closeAllConnections();
    });
  }
  console.error('MCP listening on 127.0.0.1:4318');
}
