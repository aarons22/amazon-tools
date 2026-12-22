import { createHash } from 'node:crypto';
import { devices, type Page, type Route } from 'playwright';
import { account, ReadError, profileDirectory, withChromeProfile } from '../profile.ts';
import { asinPattern, parseUsOrderHistory } from './us-order-history.ts';
import { parseUsProduct, parseUsSearch, searchPageLimit } from './us-catalog.ts';
import { parseUsOrderDetail } from './us-order-detail.ts';
import { fetchTransactionsAfter, parseTransactionsPage, transactionsPath, type Transaction } from './us-transactions.ts';
import { orderPattern } from '../profile.ts';
import type { Window } from './orders.ts';

const origin = 'https://www.amazon.com';
const orderPaths = new Set(['/your-orders/orders', '/gp/your-account/order-history']);
const detailPath = '/gp/your-account/order-details';
const searchPath = '/s';
const profilePath = /^\/gp\/profile\/(amzn1\.account\.[A-Za-z0-9]+)\/?$/;
// The container image sets this to /var/lib/amazon-mcp. There is no default location; the
// HTTP server and the debug setup refuse to start without an absolute path.
export const usRoot = process.env.AMAZON_MCP_PROFILE_ROOT ?? '';
export const agent = 'Agent/AmazonAccountMCP';
const challenge = 'form[action*="validateCaptcha"], #captchacharacters';

export type SetupViewport = { width: number; height: number; mobile: boolean };

export function withUsSession<T>(
  alias: string, signal: AbortSignal, run: (page: Page, close: () => Promise<void>, directory: string) => Promise<T>, readOnly = false, root = usRoot, viewport?: SetupViewport,
) {
  return withChromeProfile(root, alias, signal, {
    headless: true,
    javaScriptEnabled: !readOnly,
    acceptDownloads: false,
    userAgent: viewport?.mobile ? devices['Pixel 7'].userAgent + ' ' + agent : agent,
    ...(viewport && {
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.mobile,
      hasTouch: viewport.mobile,
    }),
    ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'],
  }, async (context, close, directory) => run(await context.newPage(), close, directory),
  async () => profileDirectory(root, alias, await account(alias, root)));
}

// Amazon's password step requests a passkey with required mediation. Headless Chromium
// draws no passkey dialog but still treats it as modal, which drops every click and key
// press in the remote setup view. An empty virtual authenticator declines the request at
// once, as if the user dismissed the prompt, and Amazon continues with the password form.
export async function declinePasskeyPrompts(page: Page) {
  const session = await page.context().newCDPSession(page);
  await session.send('WebAuthn.enable', { enableUI: false });
  await session.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: false, hasUserVerification: false },
  });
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

export async function waitForMobileSignIn(page: Page, timeout: number) {
  await page.waitForURL(url => url.origin === origin && orderPaths.has(url.pathname),
    { timeout, waitUntil: 'domcontentloaded' });
}

export async function desktopVerificationPage(page: Page) {
  const desktop = await page.context().newPage();
  const session = await page.context().newCDPSession(desktop);
  await session.send('Emulation.setDeviceMetricsOverride', {
    width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
  });
  await session.send('Network.setUserAgentOverride', { userAgent: agent });
  await openUsOrders(desktop);
  return desktop;
}

export function isUsReadUrl(url: URL) {
  return url.origin === origin && !url.username && !url.password &&
    (orderPaths.has(url.pathname) || url.pathname === '/gp/profile' || profilePath.test(url.pathname) ||
      url.pathname === transactionsPath || isDetailUrl(url) || isSearchUrl(url) || isProductUrl(url));
}

// The search results page, only with one query, a page number and Amazon's own ref tag.
function isProductUrl(url: URL) {
  const asin = /^\/dp\/([A-Z0-9]{10})\/?$/.exec(url.pathname)?.[1];
  return !!asin && asinPattern.test(asin) && [...url.searchParams.keys()].every(name => name === 'th' || name === 'psc');
}

function isSearchUrl(url: URL) {
  const pages = url.searchParams.getAll('page');
  return url.pathname === searchPath && url.searchParams.getAll('k').length === 1 && pages.length <= 1 &&
    pages.every(value => /^\d{1,2}$/.test(value) && Number(value) >= 2 && Number(value) <= searchPageLimit) &&
    [...url.searchParams.keys()].every(name => name === 'k' || name === 'page' || name === 'ref');
}

function isDetailUrl(url: URL) {
  const ids = url.searchParams.getAll('orderID');
  return url.pathname === detailPath && ids.length === 1 && orderPattern.test(ids[0]) &&
    [...url.searchParams.keys()].every(name => name === 'orderID' || name === 'ref_');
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

export async function withUsAccount<T>(alias: string, signal: AbortSignal, read: (page: Page) => Promise<T>, root = usRoot) {
  return withUsSession(alias, signal, async page => {
    const enrolled = await account(alias, root);
    if (!enrolled) throw new ReadError('unknown_account');
    if (await usIdentity(page) !== enrolled.identity) throw new ReadError('account_mismatch');
    const result = await read(page);
    if (await usIdentity(page) !== enrolled.identity) throw new ReadError('account_mismatch');
    signal.throwIfAborted();
    return result;
  }, true, root);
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

export async function usOrderDetail(page: Page, orderId: string) {
  if (!orderPattern.test(orderId)) throw new ReadError('invalid_order');
  await readUsPage(page, detailPath + '?' + new URLSearchParams({ orderID: orderId }));
  if (new URL(page.url()).pathname !== detailPath) throw new ReadError('unexpected_layout');
  return parseUsOrderDetail(page, orderId);
}

const transactionPagesPerCall = 10;

// Scan payment history newest first until it passes the window's start or the per-call page budget runs out.
export async function usTransactionsPage(page: Page, window: Window, startKey: string | null) {
  await readUsPage(page, transactionsPath);
  if (new URL(page.url()).pathname !== transactionsPath) throw new ReadError('unexpected_layout');
  const first = await parseTransactionsPage(page);
  let batch = startKey === null ? first : await fetchTransactionsAfter(page, first.session, startKey, agent);
  const seen: Transaction[] = [];
  for (let fetched = 1; ; fetched++) {
    seen.push(...batch.transactions);
    const oldest = batch.transactions.at(-1)?.date;
    if (batch.nextKey === null || (oldest !== undefined && oldest < window.from) || fetched >= transactionPagesPerCall) break;
    batch = await fetchTransactionsAfter(page, first.session, batch.nextKey, agent);
  }
  const dates = seen.map(row => row.date).sort();
  const reachedStart = batch.nextKey === null || (dates[0] !== undefined && dates[0] < window.from);
  return {
    transactions: seen.filter(row => row.date >= window.from && row.date <= window.to),
    nextKey: reachedStart ? null : batch.nextKey,
    coverage: {
      source: 'amazon_us_payment_transactions',
      scannedFrom: dates[0] ?? null,
      scannedTo: dates.at(-1) ?? null,
      reachedHistoryEnd: batch.nextKey === null,
      completeForWindow: reachedStart,
    },
  };
}

export async function usRefundsPage(page: Page, refundWindow: Window, amountMinor: number | undefined, startKey: string | null) {
  const { transactions, ...rest } = await usTransactionsPage(page, refundWindow, startKey);
  return {
    ...rest,
    refunds: transactions
      .filter(row => row.isRefund && (amountMinor === undefined || Math.abs(row.amountMinor) === amountMinor))
      .map(({ isRefund: _, ...row }) => row),
  };
}

export async function usSearch(page: Page, query: string, pageNumber: number) {
  const parameters = new URLSearchParams({ k: query });
  if (pageNumber > 1) parameters.set('page', String(pageNumber));
  await readUsPage(page, searchPath + '?' + parameters);
  const actual = new URL(page.url());
  if (actual.pathname !== searchPath || actual.searchParams.get('k') !== query) throw new ReadError('unexpected_layout');
  return parseUsSearch(page);
}

export async function usProduct(page: Page, asin: string) {
  if (!asinPattern.test(asin)) throw new ReadError('invalid_product');
  await readUsPage(page, '/dp/' + asin);
  return parseUsProduct(page, asin);
}
