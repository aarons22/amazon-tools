import { connectUsProfile } from './amazon/us-enrollment.ts';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { accessVerifier, AccessIdentity } from './access.ts';
import { declinePasskeyPrompts, desktopVerificationPage, openUsOrders, usIdentity, waitForMobileSignIn, waitForUsOrders, withUsSession, type SetupViewport } from './amazon/us-session.ts';
import { parseUsOrderHistory } from './amazon/us-order-history.ts';
import { end, remoteBrowser, remoteSetupHeaders, serveRemoteSetupPage } from './remote-setup.ts';

const pilotEvents: string[] = [];
function pilotEvent(event: string) {
  pilotEvents.push(new Date().toISOString().slice(11, 19) + ' ' + event.slice(0, 160));
  if (pilotEvents.length > 40) pilotEvents.shift();
}
function amazonPath(raw: string) {
  const url = URL.parse(raw);
  return url && /(^|\.)amazon\.com$/.test(url.hostname) ? url.hostname.split('.')[0] + url.pathname : undefined;
}
async function watchPilotPage(page: Parameters<typeof remoteBrowser>[0]) {
  await page.context().addInitScript(() => {
    const w = window as typeof window & { pilotSeen?: string[] };
    w.pilotSeen = [];
    for (const type of ['keydown', 'keyup', 'mousedown', 'pointerdown', 'click', 'submit']) {
      window.addEventListener(type, event => {
        setTimeout(() => w.pilotSeen!.push(type + (event.defaultPrevented ? '(prevented)' : '')), 0);
      }, true);
    }
  });
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) pilotEvent('nav ' + (amazonPath(frame.url()) ?? 'other'));
  });
  page.on('response', response => {
    const request = response.request();
    const path = amazonPath(response.url());
    if (path && request.method() === 'POST' && !path.startsWith('unagi') && !path.startsWith('fls')) {
      pilotEvent('POST ' + path + ' ' + response.status() + (request.isNavigationRequest() ? ' nav' : ''));
    }
  });
  page.on('requestfailed', request => {
    const path = amazonPath(request.url());
    if (path && ['document', 'xhr', 'fetch', 'script'].includes(request.resourceType())) {
      pilotEvent('failed ' + request.method() + ' ' + path + ' ' + request.failure()?.errorText);
    }
  });
  page.on('pageerror', error => pilotEvent('pageerror ' + error.name + ': ' + error.message.slice(0, 80)));
  page.on('popup', () => pilotEvent('popup opened'));
  page.on('dialog', dialog => pilotEvent('dialog ' + dialog.type()));
  page.context().on('page', () => pilotEvent('new page'));
}

async function enrollRemote(
  root: string, signal: AbortSignal, show: (page: Parameters<typeof remoteBrowser>[0]) => () => void,
  viewport?: SetupViewport,
) {
  const profile = 'account-' + randomBytes(12).toString('hex');
  let connected = false;
  try {
    await withUsSession(profile, signal, async (page, closeChrome, directory) => {
      if (process.env.AMAZON_MCP_PILOT === '1') await watchPilotPage(page);
      await declinePasskeyPrompts(page);
      if (process.env.AMAZON_MCP_PILOT === '1') pilotEvent('passkey prompts declined by virtual authenticator');
      await openUsOrders(page);
      const hide = show(page);
      try {
        if (viewport?.mobile) await waitForMobileSignIn(page, 180_000);
        else await waitForUsOrders(page, 180_000);
      } finally {
        hide();
      }
      const verifiedPage = viewport?.mobile ? await desktopVerificationPage(page) : page;
      if (viewport?.mobile) await waitForUsOrders(verifiedPage, 8_000);
      await parseUsOrderHistory(verifiedPage);
      const identity = await usIdentity(verifiedPage);
      await closeChrome();
      await connectUsProfile(profile, identity, directory, signal, root);
      connected = true;
    }, false, true, root, viewport);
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

  async function handle(request: IncomingMessage, response: ServerResponse) {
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
      const { acknowledged, width, height, mobile } = JSON.parse(body) ?? {};
      if (acknowledged !== true) return end(response, 400);
      let viewport: SetupViewport | undefined;
      if (width !== undefined || height !== undefined || mobile !== undefined) {
        if (!Number.isInteger(width) || !Number.isInteger(height) || typeof mobile !== 'boolean') return end(response, 400);
        viewport = {
          width: Math.max(280, Math.min(1280, width)),
          height: Math.max(400, Math.min(1000, height)),
          mobile: mobile && width < 760,
        };
      }
      if (shutdown.aborted || (session && !session.message)) return end(response, 409);
      const current: NonNullable<typeof session> = { token: randomBytes(32).toString('base64url'), owner };
      session = current;
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(210_000)]);
      void enroll(userRoot(user), signal, page => {
        current.browser = remoteBrowser(page, origin, () => Boolean(current.browser), viewport?.mobile, pilotEvent);
        return () => { current.browser = undefined; };
      }, viewport).then(
        () => { current.message = `Amazon account connected. You can close this tab and ask your MCP client to list your recent Amazon orders.`; },
        error => {
          pilotEvent('enrollment failed ' + (error instanceof Error ? error.name + ' ' + error.message.split('\n')[0].slice(0, 80) : typeof error));
          current.message = 'Amazon account could not be verified. Reload this page to try again.';
        },
      ).finally(() => {
        current.browser = undefined;
        setTimeout(() => { if (session === current) session = undefined; }, 60_000).unref();
      });
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify({ token: current.token }));
    }
    if (pilotEvents.length && process.env.AMAZON_MCP_PILOT === '1') {
      response.setHeader('X-Pilot-Events', pilotEvents.splice(0).join(' | ').replace(/[^\x20-\x7e]/g, '?'));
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
    } catch (error) {
      if (process.env.AMAZON_MCP_PILOT === '1') {
        console.warn('Pilot setup relay failed', path, error instanceof Error ? error.name : typeof error);
      }
      end(response, session?.browser ? 400 : 409);
    }
  }
  return { handle, active: () => Boolean(session && !session.message) };
}
