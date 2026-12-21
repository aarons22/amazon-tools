import { connectUsProfile } from './amazon/us-enrollment.ts';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { accessVerifier, AccessIdentity } from './access.ts';
import { openUsOrders, usIdentity, waitForUsOrders, withUsSession } from './amazon/us-session.ts';
import { parseUsOrderHistory } from './amazon/us-order-history.ts';
import { end, remoteBrowser, remoteSetupHeaders, serveRemoteSetupPage } from './remote-setup.ts';

async function enrollRemote(root: string, signal: AbortSignal, show: (page: Parameters<typeof remoteBrowser>[0]) => () => void) {
  const profile = 'account-' + randomBytes(12).toString('hex');
  let connected = false;
  try {
    await withUsSession(profile, signal, async (page, closeChrome, directory) => {
      await openUsOrders(page);
      const hide = show(page);
      try {
        await waitForUsOrders(page, 180_000);
      } finally {
        hide();
      }
      await parseUsOrderHistory(page);
      const identity = await usIdentity(page);
      await closeChrome();
      await connectUsProfile(profile, identity, directory, signal, root);
      connected = true;
    }, false, true, root);
  } finally {
    if (!connected) await rm(join(root, profile), { recursive: true, force: true });
  }
}

export function setupHttp(
  origin: string, verifyAccess: ReturnType<typeof accessVerifier>, shutdown: AbortSignal,
  userRoot: (user: AccessIdentity) => string, enroll = enrollRemote,
) {
  let session: {
    token: string;
    owner: string;
    browser?: ReturnType<typeof remoteBrowser>;
    message?: string;
  } | undefined;

  return async (request: IncomingMessage, response: ServerResponse) => {
    remoteSetupHeaders(response);
    if (request.headers.host !== new URL(origin).host) return end(response, 403);
    const assertion = request.headers['cf-access-jwt-assertion'];
    const user = await verifyAccess(typeof assertion === 'string' ? assertion : undefined);
    if (!user) return end(response, 401);
    const owner = JSON.stringify([user.issuer, user.subject]);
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
      const { acknowledged } = JSON.parse(body) ?? {};
      if (acknowledged !== true) return end(response, 400);
      if (shutdown.aborted || (session && !session.message)) return end(response, 409);
      const current: NonNullable<typeof session> = { token: randomBytes(32).toString('base64url'), owner };
      session = current;
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(210_000)]);
      void enroll(userRoot(user), signal, page => {
        current.browser = remoteBrowser(page, origin, () => Boolean(current.browser));
        return () => { current.browser = undefined; };
      }).then(
        () => { current.message = `Amazon account connected. You can close this tab and ask your MCP client to list your recent Amazon orders.`; },
        () => { current.message = 'Amazon account could not be verified. Reload this page to try again.'; },
      ).finally(() => {
        current.browser = undefined;
        setTimeout(() => { if (session === current) session = undefined; }, 60_000).unref();
      });
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify({ token: current.token }));
    }
    if (!session || session.owner !== owner || request.headers['x-setup-session'] !== session.token) return end(response, 403);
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
