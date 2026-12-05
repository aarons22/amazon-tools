import type { Locator, Page } from 'playwright';
import { z } from 'zod';
import { orderPattern, ReadError, visit } from '../profile.ts';

export const date = z.iso.date();
const amount = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());
const orderId = z.string().regex(orderPattern);
const text = z.string().min(1).max(200);

function checked<T>(schema: z.ZodType<T>, data: unknown) {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new ReadError('unexpected_layout');
  return parsed.data;
}

async function rows(locator: Locator) {
  return locator.evaluateAll(elements => elements.map(element => ({ ...(element as HTMLElement).dataset })));
}

const summarySchema = z.object({ order: orderId, date, amount });
const itemSchema = z.object({ item: text, title: text, quantity: amount });
const eventSchema = z.object({
  status: text,
  items: z.string().optional().transform(value => value?.split(',') ?? []),
});

async function summaries(locator: Locator) {
  return checked(z.array(summarySchema), await rows(locator)).map(row => ({
    orderId: row.order, purchaseDate: row.date, amountMinor: row.amount, currency: 'USD',
  }));
}

export type Window = { from: string; to: string };

export async function ordersPage(page: Page, window: Window, offset: number) {
  await visit(page, '/orders?' + new URLSearchParams({ ...window, offset: String(offset) }));
  const main = page.locator('main[data-page="orders"]');
  if (await main.count() !== 1) throw new ReadError('unexpected_layout');
  const orders = await summaries(main.locator('[data-order]'));
  const more = await main.getAttribute('data-more');
  if ((!orders.length && await main.locator('[data-empty]').count() !== 1) ||
      !['true', 'false'].includes(more ?? '') || (!orders.length && more === 'true')) {
    throw new ReadError('unexpected_layout');
  }
  return { orders, next: more === 'true' ? offset + orders.length : null };
}

export async function orderDetail(page: Page, id: string) {
  if (!orderPattern.test(id)) throw new ReadError('invalid_order');
  await visit(page, '/orders/' + id);
  const main = page.locator('main[data-page="order"]');
  const [order, ...extra] = await summaries(main);
  if (order?.orderId !== id || extra.length) throw new ReadError('unexpected_layout');

  const items = checked(z.array(itemSchema).min(1), await rows(main.locator('[data-item]')));
  const returns = checked(z.array(eventSchema.extend({ return: text })), await rows(main.locator('[data-return]')));
  const refunds = checked(z.array(eventSchema.extend({
    refund: text, date: date.optional(), amount: amount.optional(),
  })), await rows(main.locator('[data-refund]')));
  const itemIds = new Set(items.map(item => item.item));
  if ([...returns, ...refunds].some(event => event.items.some(item => !itemIds.has(item)))) {
    throw new ReadError('unexpected_layout');
  }
  return {
    ...order, items,
    returns: returns.map(event => ({ returnId: event.return, status: event.status, itemIds: event.items })),
    refunds: refunds.map(event => ({
      refundId: event.refund, orderId: id, itemIds: event.items, status: event.status,
      issueDate: event.date ?? null, amountMinor: event.amount ?? null, currency: order.currency,
    })),
    source: 'synthetic_order_detail', observedAt: new Date().toISOString(),
  };
}
