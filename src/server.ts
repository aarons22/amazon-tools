import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { date, orderDetail, ordersPage } from './amazon/orders.ts';
import { refundPage } from './amazon/refunds.ts';
import { aliasPattern, listAccounts, orderPattern, readAs, ReadError, settings } from './profile.ts';

const server = new McpServer({ name: 'amazon-account-fixtures', version: '0.1.0' });
const lifetime = new AbortController();
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const account = z.string().regex(aliasPattern);
const window = z.strictObject({ from: date, to: date }).refine(value => value.from <= value.to);
const cursor = z.uuid().optional();
const continuations = new Map<string, { scope: string; offset: number; expiresAt: number }>();

function position(token: string | undefined, scope: string) {
  if (!token) return 0;
  const state = continuations.get(token);
  if (!state || state.expiresAt <= Date.now() || state.scope !== scope) throw new ReadError('invalid_cursor');
  return state.offset;
}

function continuation(scope: string, offset: number | null) {
  if (offset === null) return null;
  if (continuations.size >= 128) {
    const oldest = continuations.keys().next();
    if (!oldest.done) continuations.delete(oldest.value);
  }
  const token = randomUUID();
  continuations.set(token, { scope, offset, expiresAt: Date.now() + 10 * 60_000 });
  return token;
}

async function respond(work: () => Promise<Record<string, unknown>>) {
  try {
    const data = await work();
    return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text' as const, text: error instanceof ReadError ? error.message : 'read_failed' }],
    };
  }
}

const operationSignal = (signal: AbortSignal) =>
  AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(30_000)]);

server.registerTool('list_accounts', {
  description: 'List enrolled synthetic account aliases. Does not check session status.', annotations,
  inputSchema: z.strictObject({}),
}, () => respond(async () => ({
  accounts: (await listAccounts()).map(alias => ({ alias, marketplace: 'synthetic-us' })),
})));

server.registerTool('list_orders', {
  description: 'Read one page of synthetic orders by purchase date.', annotations,
  inputSchema: z.strictObject({ account, purchaseWindow: window, cursor }),
}, (input, { signal }) => respond(async () => {
  const scope = JSON.stringify(['orders', input.account, input.purchaseWindow.from, input.purchaseWindow.to]);
  const offset = position(input.cursor, scope);
  const result = await readAs(input.account, operationSignal(signal), page => ordersPage(page, input.purchaseWindow, offset));
  return {
    orders: result.orders, nextCursor: continuation(scope, result.next),
    coverage: { purchaseWindow: input.purchaseWindow, source: 'synthetic_order_history', observedAt: new Date().toISOString() },
  };
}));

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
  const scope = JSON.stringify(['refunds', input.account, purchaseWindow.from, purchaseWindow.to,
    input.refundWindow.from, input.refundWindow.to, input.amountMinor, input.currency]);
  const offset = position(input.cursor, scope);
  const result = await readAs(input.account, operationSignal(signal), page =>
    refundPage(page, purchaseWindow, input.refundWindow, input.amountMinor, offset));
  return {
    refunds: result.refunds, nextCursor: continuation(scope, result.next), retryCursor: continuation(scope, result.retry),
    coverage: { ...result.coverage, observedAt: new Date().toISOString() },
  };
}));

const transport = new StdioServerTransport();
server.server.onclose = () => lifetime.abort();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    lifetime.abort();
    void server.close();
  });
}
try {
  settings();
  await server.connect(transport);
} catch {
  console.error('server_start_failed');
  process.exitCode = 1;
}
