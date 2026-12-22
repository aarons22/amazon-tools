import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { date, orderDetail, ordersPage } from './amazon/orders.ts';
import { usOrderDetail, usOrdersPage, usRefundsPage, usRoot, usProduct, usSearch, usTransactionsPage, withUsAccount } from './amazon/us-session.ts';
import { refundPage } from './amazon/refunds.ts';
import { productAsinFrom, searchPageLimit, takeCatalogRead } from './amazon/us-catalog.ts';
import { account as readAccount, aliasPattern, listAccounts, orderPattern, readAs, removeAccount, ReadError, settings } from './profile.ts';

// Production runs in 'us' mode. 'fixture' mode reads the synthetic pages in test/fixture.ts and is only used by tests.
const mode = process.env.AMAZON_MCP_MODE ?? 'us';
if (mode !== 'us' && mode !== 'fixture') throw new Error('invalid_mode');
export const live = mode === 'us';
if (!live) settings();
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: live };
const account = z.string().regex(aliasPattern);
const window = z.strictObject({ from: date, to: date }).refine(value => value.from <= value.to);
const cursor = z.uuid().optional();
const continuations = new Map<string, { scope: string; offset: number; year?: number; key?: string; expiresAt: number }>();

function position(token: string | undefined, scope: string) {
  if (!token) return { offset: 0, year: undefined, key: undefined };
  const state = continuations.get(token);
  if (!state || state.expiresAt <= Date.now() || state.scope !== scope) throw new ReadError('invalid_cursor');
  return state;
}

function continuation(scope: string, offset: number | null, year?: number, key?: string) {
  if (offset === null) return null;
  if (continuations.size >= 128) {
    const oldest = continuations.keys().next();
    if (!oldest.done) continuations.delete(oldest.value);
  }
  const token = randomUUID();
  continuations.set(token, { scope, offset, year, key, expiresAt: Date.now() + 10 * 60_000 });
  return token;
}

const hints: Record<string, string> = {
  sign_in_required: 'The Amazon session for this account expired. Ask the user to sign in to the same Amazon account on this connector\'s setup page.',
  unknown_account: 'This alias is not available here. Call list_accounts for the enrolled aliases, or connect a new account as described in this server\'s instructions.',
  account_not_enrolled: 'Ask the user to connect this account on this connector\'s setup page.',
  rate_limited: 'This connector allows 20 Amazon search or product pages per account every 10 minutes. Tell the user and try again later; do not retry right away.',
  invalid_product: 'Pass a 10-character ASIN or an amazon.com product link (for example https://www.amazon.com/dp/B0BSYFB99D). Short a.co links are not supported.',
  access_blocked: 'Amazon showed a robot check or refused the page. Do not retry; tell the user.',
  profile_busy: 'Another read or a setup window is using this account\'s browser profile. Try again once it finishes.',
};

function instructions(setupUrl?: string) {
  const accountSelection = [
    'Before calling remove_account, name the account and ask the user to explicitly confirm removal. This deletes the saved Chrome profile from this service.',
    'Call list_accounts before an account-specific request. If exactly one account is enrolled, select it automatically.',
    'If multiple accounts are enrolled and the user has not specified one, ask which account to use. If the user requests all accounts, present results separately for each account.',
    'Use displayName (usually the saved email hint) in questions and result headings when available. Fall back to the nickname if no displayName is available, and if display names are identical, distinguish choices by their position in the account list. Use the alias field as the account argument in tool calls.',
  ];
  if (setupUrl) return [
    ...accountSelection,
    `If no accounts are listed, direct the user to ${setupUrl} to click Connect Amazon and complete Amazon sign-in in the browser. Call list_accounts again after they finish.`,
    `To refresh an expired session, send the user to the same setup page and ask them to sign in to the same Amazon account. Never ask for an Amazon password in chat.`,
  ].join('\n');
  return [
    ...accountSelection,
    'Accounts are connected through this connector\'s setup page, never through these tools. Never ask for an Amazon password in chat.',
  ].join('\n');
}

async function toolResult(work: () => Promise<Record<string, unknown>>, setupUrl?: string) {
  try {
    const data = await work();
    return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
  } catch (error) {
    const hint = error instanceof ReadError && setupUrl &&
      (error.message === 'sign_in_required' || error.message === 'account_not_enrolled')
      ? `Open ${setupUrl} and sign in to the same Amazon account in the browser.`
      : error instanceof ReadError ? hints[error.message] : undefined;
    return {
      isError: true,
      content: [{ type: 'text' as const, text: error instanceof ReadError
        ? error.message + (hint ? ': ' + hint : '')
        : 'read_failed' }],
    };
  }
}

const icon = 'data:image/png;base64,' + readFileSync(new URL('../assets/icon.png', import.meta.url)).toString('base64');

export function createServer(lifetime: AbortSignal, setupUrl?: string, profileRoot?: string) {
  const root = live ? profileRoot ?? usRoot : profileRoot;
  const respond = (work: () => Promise<Record<string, unknown>>) => toolResult(work, setupUrl);
  const server = new McpServer(
    {
      name: live ? 'amazon-account-us' : 'amazon-account-fixtures', version: '0.1.0',
      icons: [{ src: icon, mimeType: 'image/png', sizes: ['256x256'] }],
    },
    { instructions: instructions(setupUrl) },
  );
  const operationSignal = (signal: AbortSignal) =>
    AbortSignal.any([signal, lifetime, AbortSignal.timeout(30_000)]);

  server.registerTool('list_accounts', {
    description: 'List enrolled accounts with nicknames (aliases) and optional email display names. Does not check session status. Accounts are added outside these tools; see the server instructions.', annotations,
    inputSchema: z.strictObject({}),
  }, () => respond(async () => {
    const accounts = await Promise.all((await listAccounts(root)).map(async (alias, index) => {
      const displayName = (await readAccount(alias, root))?.emailHint
        ?? (live && /^account-[a-f0-9]{24}$/.test(alias) ? `Amazon account ${index + 1}` : undefined);
      return {
        alias,
        marketplace: live ? 'amazon-us' : 'synthetic-us',
        ...(displayName ? { displayName } : {}),
      };
    }));
    if (accounts.length) return { accounts };
    return {
      accounts,
      message: setupUrl
        ? `No Amazon accounts are enrolled. Open ${setupUrl} and click Connect Amazon. Then ask again.`
        : 'No accounts are enrolled.',
      ...(setupUrl ? { setupUrl } : {}),
    };
  }));

  if (live) {
    server.registerTool('remove_account', {
      description: 'Remove one Amazon account from this connector and delete its saved Chrome profile. Ask the user to explicitly confirm before calling this tool.',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: z.strictObject({ account, confirmed: z.literal(true) }),
    }, input => respond(async () => {
      if (!await removeAccount(input.account, profileRoot ?? usRoot)) throw new ReadError('unknown_account');
      return { removed: true };
    }));
  }

  server.registerTool('list_orders', {
    description: live
      ? 'Read one page of orders by purchase date, with the item titles, ASINs and quantities shown in order history. Some orders, such as Whole Foods pickups, list no items.'
      : 'Read one page of orders by purchase date.', annotations,
    inputSchema: z.strictObject({ account, purchaseWindow: window, cursor }),
  }, (input, { signal }) => respond(async () => {
    const scope = JSON.stringify([root, 'orders', input.account, input.purchaseWindow.from, input.purchaseWindow.to]);
    const { offset, year } = position(input.cursor, scope);
    if (live) {
      const calendarYear = year ?? Number(input.purchaseWindow.to.slice(0, 4));
      const result = await withUsAccount(input.account, operationSignal(signal), page =>
        usOrdersPage(page, input.purchaseWindow, calendarYear, offset), root);
      return {
        orders: result.orders, nextCursor: continuation(scope, result.next?.offset ?? null, result.next?.year),
        coverage: {
          purchaseWindow: input.purchaseWindow, source: result.source, observedAt: result.observedAt,
          searchedYear: calendarYear, pageIndex: offset,
        },
      };
    }
    const result = await readAs(input.account, operationSignal(signal), page => ordersPage(page, input.purchaseWindow, offset));
    return {
      orders: result.orders, nextCursor: continuation(scope, result.next),
      coverage: { purchaseWindow: input.purchaseWindow, source: 'synthetic_order_history', observedAt: new Date().toISOString() },
    };
  }));

  if (live) {
    server.registerTool('get_order', {
      description: 'Read one order\'s detail page: shipments with their displayed status (delivered, refunded, return complete, cancelled), items with ASIN, seller, quantity and unit price, and the charge summary including grand total and refund total. Refund dates are not shown here; use find_refunds.',
      annotations,
      inputSchema: z.strictObject({ account, orderId: z.string().regex(orderPattern) }),
    }, (input, { signal }) => respond(async () => {
      return withUsAccount(input.account, operationSignal(signal), page => usOrderDetail(page, input.orderId), root);
    }));

    server.registerTool('list_transactions', {
      description: 'List Amazon payment history (card charges and refunds) by the date the payment was made, newest first. Each transaction has its date, signed amount in cents (charges negative, refunds positive), status, linked order numbers, merchant descriptor and payment method name. Use it to match bank or card transactions to orders. One call scans up to 200 transactions; when coverage.completeForWindow is false, pass nextCursor to keep going.',
      annotations,
      inputSchema: z.strictObject({ account, paymentWindow: window, cursor }),
    }, (input, { signal }) => respond(async () => {
      const scope = JSON.stringify([root, 'us-transactions', input.account, input.paymentWindow.from, input.paymentWindow.to]);
      const { key } = position(input.cursor, scope);
      if (input.cursor && !key) throw new ReadError('invalid_cursor');
      const result = await withUsAccount(input.account, operationSignal(signal), page =>
        usTransactionsPage(page, input.paymentWindow, key ?? null), root);
      return {
        transactions: result.transactions.map(({ isRefund: _, ...row }) => row),
        nextCursor: result.nextKey === null ? null : continuation(scope, 0, undefined, result.nextKey),
        coverage: { paymentWindow: input.paymentWindow, ...result.coverage, observedAt: new Date().toISOString() },
      };
    }));

    server.registerTool('find_refunds', {
      description: 'Find refunds in Amazon payment history by the date the refund was issued, newest first. Each refund has its date, amount in cents, linked order numbers and payment method name. One call scans up to 200 payment transactions; when coverage.completeForWindow is false, pass nextCursor to keep searching older history.',
      annotations,
      inputSchema: z.strictObject({
        account, refundWindow: window, amountMinor: z.number().int().positive().optional(), cursor,
      }),
    }, (input, { signal }) => respond(async () => {
      const scope = JSON.stringify([root, 'us-refunds', input.account, input.refundWindow.from, input.refundWindow.to, input.amountMinor]);
      const { key } = position(input.cursor, scope);
      if (input.cursor && !key) throw new ReadError('invalid_cursor');
      const result = await withUsAccount(input.account, operationSignal(signal), page =>
        usRefundsPage(page, input.refundWindow, input.amountMinor, key ?? null), root);
      return {
        refunds: result.refunds,
        nextCursor: result.nextKey === null ? null : continuation(scope, 0, undefined, result.nextKey),
        coverage: { refundWindow: input.refundWindow, ...result.coverage, observedAt: new Date().toISOString() },
      };
    }));

    server.registerTool('search_products', {
      description: 'Search Amazon.com products as the signed-in account sees them, so delivery estimates use the account\'s default address. Sponsored results are always left out; sponsoredExcluded counts them. Each result has ASIN, title, brand (when Amazon shows it separately), full-size image URL, price and list price in cents, Prime badge, rating, rating count, recent purchases, badge and the delivery lines Amazon shows. Pass nextCursor with the same arguments for the next page. Searches and product lookups share a limit of 20 pages per account every 10 minutes, so search only as much as the user needs.',
      annotations,
      inputSchema: z.strictObject({ account, query: z.string().trim().min(1).max(200), cursor }),
    }, (input, { signal }) => respond(async () => {
      const scope = JSON.stringify([root, 'us-search', input.account, input.query]);
      const { offset } = position(input.cursor, scope);
      const pageNumber = offset || 1;
      takeCatalogRead(input.account);
      const result = await withUsAccount(input.account, operationSignal(signal), page =>
        usSearch(page, input.query, pageNumber), root);
      return {
        results: result.results,
        sponsoredExcluded: result.sponsoredExcluded,
        nextCursor: continuation(scope, result.hasNextPage && pageNumber < searchPageLimit ? pageNumber + 1 : null),
        coverage: { query: input.query, page: pageNumber, observedAt: new Date().toISOString() },
      };
    }));

    server.registerTool('get_product', {
      description: 'Look up one Amazon.com product by ASIN or amazon.com product link, as the signed-in account sees it. Returns title, every product image URL (main image first, with Amazon\'s variant tag), rating and each buying option (new, used, fast local delivery) with price in cents, Prime badge, stock message, ships from, sold by and delivery options (time, price, condition, order cutoff). Shares the search limit of 20 pages per account every 10 minutes.',
      annotations,
      inputSchema: z.strictObject({ account, product: z.string().trim().min(10).max(2000) }),
    }, (input, { signal }) => respond(async () => {
      const asin = productAsinFrom(input.product);
      takeCatalogRead(input.account);
      return withUsAccount(input.account, operationSignal(signal), page => usProduct(page, asin), root);
    }));
  } else {
    server.registerTool('get_order', {
      description: 'Read items, returns and refunds linked to one synthetic order.', annotations,
      inputSchema: z.strictObject({ account, orderId: z.string().regex(orderPattern) }),
    }, (input, { signal }) => respond(() =>
      readAs(input.account, operationSignal(signal), page => orderDetail(page, input.orderId))));

    server.registerTool('find_refunds', {
      description: 'Read refunds from one page of synthetic purchases within the stated coverage. Undated refunds may need reconciliation.',
      annotations,
      inputSchema: z.strictObject({
        account, refundWindow: window, purchaseWindow: window.optional(), amountMinor: z.number().int().nonnegative().optional(),
        currency: z.literal('USD').optional(), cursor,
      }),
    }, (input, { signal }) => respond(async () => {
      const purchaseWindow = input.purchaseWindow ?? input.refundWindow;
      const scope = JSON.stringify([root, 'refunds', input.account, purchaseWindow.from, purchaseWindow.to,
        input.refundWindow.from, input.refundWindow.to, input.amountMinor, input.currency]);
      const { offset } = position(input.cursor, scope);
      const result = await readAs(input.account, operationSignal(signal), page =>
        refundPage(page, purchaseWindow, input.refundWindow, input.amountMinor, offset));
      return {
        refunds: result.refunds, nextCursor: continuation(scope, result.next), retryCursor: continuation(scope, result.retry),
        coverage: { ...result.coverage, observedAt: new Date().toISOString() },
      };
    }));
  }
  return server;
}

