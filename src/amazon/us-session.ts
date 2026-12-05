import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page, Route } from 'playwright';
import { account, ReadError, withChromeProfile } from '../profile.ts';
import { parseUsOrderHistory } from './us-order-history.ts';
import type { Window } from './orders.ts';

const origin = 'https://www.amazon.com';
const orderPaths = new Set(['/your-orders/orders', '/gp/your-account/order-history']);
const profilePath = /^\/gp\/profile\/(amzn1\.account\.[A-Za-z0-9]+)\/?$/;
export const usRoot = join(homedir(), 'Library', 'Application Support', 'Amazon Account MCP');
const agent = 'Agent/AmazonAccountMCP';
const challenge = 'form[action*="validateCaptcha"], #captchacharacters';

export function withUsSession<T>(
  alias: string, signal: AbortSignal, run: (page: Page) => Promise<T>, readOnly = false,
) {
  return withChromeProfile(usRoot, alias, signal, {
    // Sign-in needs a visible window; verified reads run without one.
    headless: readOnly,
    javaScriptEnabled: !readOnly,
    acceptDownloads: false,
    userAgent: agent,
    ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'],
  }, async context => run(await context.newPage()));
}

export async function openUsOrders(page: Page) {
  const response = await page.goto(origin + '/your-orders/orders', { waitUntil: 'domcontentloaded' });
  if (response?.status() === 403 || response?.status() === 429) throw new ReadError('access_blocked');
}

export async function waitForUsOrders(page: Page, timeout: number) {
  const gate = page.locator(challenge);
  const orders = page.locator('.order-card, .no-orders-section');
  await orders.or(gate).filter({ visible: true }).first().waitFor({ timeout });
  if (await gate.first().isVisible()) throw new ReadError('access_blocked');
  const url = new URL(page.url());
  if (url.origin !== origin || !orderPaths.has(url.pathname)) throw new ReadError('unexpected_page');
}

export function isUsReadUrl(url: URL) {
  return url.origin === origin && !url.username && !url.password &&
    (orderPaths.has(url.pathname) || url.pathname === '/gp/profile' || profilePath.test(url.pathname));
}

function checkPage(url: URL, status: number | undefined) {
  if (url.origin === origin && url.pathname.startsWith('/ap/')) throw new ReadError('sign_in_required');
  if (!isUsReadUrl(url)) throw new ReadError('redirect_blocked');
  if (status === 401) throw new ReadError('sign_in_required');
  if (status === 403 || status === 429) throw new ReadError('access_blocked');
  if (status !== 200) throw new ReadError('page_unavailable');
}

export async function readUsPage(page: Page, path: string) {
  let target = new URL(path, origin);
  let redirected: URL | undefined | null;
  let upstreamStatus: number | undefined;
  const routeHandler = async (route: Route) => {
    const req = route.request();
    if (req.method() !== 'GET' || req.resourceType() !== 'document' || req.url() !== target.href) {
      await route.abort().catch(() => {});
      return;
    }
    try {
      const response = await route.fetch({ maxRedirects: 0, timeout: 5_000 });
      try {
        upstreamStatus = response.status();
        if (upstreamStatus >= 300 && upstreamStatus < 400) {
          redirected = URL.parse(response.headers().location ?? '', target);
          await route.fulfill({ status: 409, contentType: 'text/html', body: '<main>Redirect stopped</main>' });
        } else if (upstreamStatus !== 200) {
          await route.fulfill({ status: upstreamStatus, contentType: 'text/html', body: '<main>Unavailable</main>' });
        } else {
          await route.fulfill({ response });
        }
      } finally {
        await response.dispose();
      }
    } catch {
      await route.abort().catch(() => {});
    }
  };
  await page.route('**/*', routeHandler);
  try {
    for (let step = 0; step < 4; step++) {
      if (!isUsReadUrl(target)) throw new ReadError('redirect_blocked');
      redirected = undefined;
      upstreamStatus = undefined;
      const response = await page.goto(target.href, { waitUntil: 'domcontentloaded' }).catch(() => null);
      if (redirected !== undefined) {
        if (redirected === null) throw new ReadError('redirect_blocked');
        checkPage(redirected, 200);
        target = redirected;
        continue;
      }
      checkPage(new URL(page.url()), upstreamStatus ?? response?.status());
      if (await page.locator(challenge).count()) throw new ReadError('access_blocked');
      return;
    }
    throw new ReadError('redirect_blocked');
  } finally {
    await page.unroute('**/*', routeHandler);
  }
}

export async function usIdentity(page: Page) {
  await readUsPage(page, '/gp/profile');
  const id = profilePath.exec(new URL(page.url()).pathname)?.[1];
  if (!id) throw new ReadError('account_unverified');
  return createHash('sha256').update(id).digest('hex');
}

export async function withUsAccount<T>(alias: string, signal: AbortSignal, read: (page: Page) => Promise<T>) {
  return withUsSession(alias, signal, async page => {
    const enrolled = await account(alias, usRoot);
    if (!enrolled) throw new ReadError('unknown_account');
    if (await usIdentity(page) !== enrolled.identity) throw new ReadError('account_mismatch');
    const result = await read(page);
    if (await usIdentity(page) !== enrolled.identity) throw new ReadError('account_mismatch');
    signal.throwIfAborted();
    return result;
  }, true);
}

export async function usOrdersPage(page: Page, window: Window, year: number, offset: number) {
  const yearFilter = 'year-' + year;
  const parameters = new URLSearchParams({ timeFilter: yearFilter });
  if (offset > 0) parameters.set('page', String(offset));
  await readUsPage(page, '/your-orders/orders?' + parameters);
  const actual = new URL(page.url());
  if (!orderPaths.has(actual.pathname) || Number(actual.searchParams.get('page') ?? 0) !== offset) {
    throw new ReadError('unexpected_layout');
  }
  const filter = page.locator('select[name="timeFilter"], select#time-filter').first();
  if (!await filter.count()) throw new ReadError('unexpected_layout');
  const displayed = await filter.inputValue();
  if (displayed !== yearFilter) throw new ReadError('unsupported_purchase_year');
  const history = await parseUsOrderHistory(page);
  if (history.orders.some(order => !order.purchaseDate.startsWith(year + '-'))) throw new ReadError('unexpected_layout');
  const link = page.locator('.a-pagination .a-last a').first();
  const href = await link.count() ? await link.getAttribute('href') : null;
  if (href) {
    const url = URL.parse(href, actual);
    if (!url || !isUsReadUrl(url) || !orderPaths.has(url.pathname) ||
        Number(url.searchParams.get('page')) !== offset + 1) throw new ReadError('unexpected_layout');
  }
  return {
    ...history,
    orders: history.orders.filter(order => order.purchaseDate >= window.from && order.purchaseDate <= window.to),
    next: href ? { year, offset: offset + 1 } :
      year > Number(window.from.slice(0, 4)) ? { year: year - 1, offset: 0 } : null,
  };
}
