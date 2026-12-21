import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { startHttp } from './http.ts';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { date, orderDetail, ordersPage } from './amazon/orders.ts';
import { usOrderDetail, usOrdersPage, usRefundsPage, usRoot, usTransactionsPage, withUsAccount } from './amazon/us-session.ts';
import { refundPage } from './amazon/refunds.ts';
import { account as readAccount, aliasPattern, listAccounts, orderPattern, readAs, removeAccount, ReadError, settings } from './profile.ts';

const mode = process.env.AMAZON_MCP_MODE ?? 'fixture';
const live = mode === 'us';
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

const setupCommand = live ? 'npm run setup:us -- <alias>' : 'npm run setup -- <alias>';
const hints: Record<string, string> = {
  sign_in_required: `The Amazon session for this account expired. On the Mac running this server, run \`${setupCommand}\` with the same alias from the amazon-tools project directory and sign in in the Chrome window that opens.`,
  unknown_account: 'This alias is not available here. Call list_accounts for the enrolled aliases, or enroll a new one as described in this server\'s instructions.',
  account_not_enrolled: `Enroll this alias with \`${setupCommand}\` on the Mac running this server.`,
  profile_busy: 'Another read or a setup window is using this account\'s Chrome profile. Try again once it finishes.',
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
    `Each Amazon account is enrolled under a short alias, such as "personal", on the Mac that runs this server. You cannot enroll accounts through these tools.`,
    `To add an account: in a terminal on that Mac, in the amazon-tools project directory, run \`${setupCommand}\` with a new lowercase alias. A Chrome window opens; the person signs in to Amazon there, never in chat. Setup verifies Your Orders and closes Chrome.`,
    `To refresh an expired session (error sign_in_required), run the same setup command with the existing alias. Never ask for an Amazon password in chat.`,
    `Call list_accounts afterward to confirm the account appears.`,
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

function createServer(lifetime: AbortSignal, setupUrl?: string, profileRoot?: string) {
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
        : `No accounts are enrolled. On the server, run ${setupCommand} to enroll an account.`,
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

try {
  if (!live && mode !== 'fixture') throw new ReadError('invalid_mode');
  if (!live) settings();
  if (process.argv[2] === '--http') {
    if (!live) throw new ReadError('invalid_mode');
    await startHttp(createServer);
  } else {
    const lifetime = new AbortController();
    const server = createServer(lifetime.signal);
    server.server.onclose = () => lifetime.abort();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        lifetime.abort();
        void server.close();
      });
    }
    await server.connect(new StdioServerTransport());
  }
} catch {
  console.error('server_start_failed');
  process.exitCode = 1;
}
