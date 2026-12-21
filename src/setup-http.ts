import { saveUsEnrollment } from './amazon/us-enrollment.ts';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { accessVerifier } from './access.ts';
import { openUsOrders, usIdentity, waitForUsOrders, withUsSession } from './amazon/us-session.ts';
import { parseUsOrderHistory } from './amazon/us-order-history.ts';
import { aliasPattern } from './profile.ts';
import { end, remoteBrowser, remoteSetupHeaders, serveRemoteSetupPage } from './remote-setup.ts';

async function enrollRemote(alias: string, signal: AbortSignal, show: (page: Parameters<typeof remoteBrowser>[0]) => () => void) {
  await withUsSession(alias, signal, async (page, closeChrome) => {
    await openUsOrders(page);
    const hide = show(page);
    try {
      await waitForUsOrders(page, 180_000);
    } finally {
      hide();
    }
    await parseUsOrderHistory(page);
    const identity = await usIdentity(page);
    signal.throwIfAborted();
    await saveUsEnrollment(alias, identity, signal, closeChrome);
  }, false, true);
}

export function setupHttp(
  origin: string, verifyAccess: ReturnType<typeof accessVerifier>, shutdown: AbortSignal,
  enroll = enrollRemote,
) {
  let session: {
    token: string;
    browser?: ReturnType<typeof remoteBrowser>;
    message?: string;
  } | undefined;

  return async (request: IncomingMessage, response: ServerResponse) => {
    remoteSetupHeaders(response);
    if (request.headers.host !== new URL(origin).host) return end(response, 403);
    const assertion = request.headers['cf-access-jwt-assertion'];
    if (!await verifyAccess(typeof assertion === 'string' ? assertion : undefined)) return end(response, 401);
    const path = request.url?.slice('/setup'.length) ?? '';
    if (request.method === 'GET' && (path === '' || path === '/setup.js')) {
      return serveRemoteSetupPage(path, '/setup', response);
    }
    if (request.method === 'POST' && path === '/start') {
      if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') return end(response, 403);
      let body = '';
      for await (const chunk of request) {
        body += chunk.toString();
        if (body.length > 512) return end(response, 413);
      }
      const { alias, acknowledged } = JSON.parse(body) ?? {};
      if (acknowledged !== true || typeof alias !== 'string' || !aliasPattern.test(alias)) return end(response, 400);
      if (shutdown.aborted || (session && !session.message)) return end(response, 409);
      const current: NonNullable<typeof session> = { token: randomBytes(32).toString('base64url') };
      session = current;
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(210_000)]);
      void enroll(alias, signal, page => {
        current.browser = remoteBrowser(page, origin, () => Boolean(current.browser));
        return () => { current.browser = undefined; };
      }).then(
        () => { current.message = `Amazon account connected. You can close this tab and ask your MCP client to list recent Amazon orders for ${alias}.`; },
        () => { current.message = 'Amazon account could not be verified. Reload this page to try again.'; },
      ).finally(() => {
        current.browser = undefined;
        setTimeout(() => { if (session === current) session = undefined; }, 60_000).unref();
      });
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify({ token: current.token }));
    }
    if (!session || request.headers['x-setup-session'] !== session.token) return end(response, 403);
    if (session.message) {
      response.setHeader('Content-Type', 'application/json');
      response.statusCode = 409;
      return response.end(JSON.stringify({ message: session.message }));
    }
    const current = session;
    if (!current.browser) return end(response, path === '/frame' ? 202 : 409);
    try {
      await current.browser(path, request, response);
    } catch {
      end(response, session?.browser ? 400 : 409);
    }
  };
}
