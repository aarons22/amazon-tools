import type { Page } from 'playwright';
import { orderPattern, ReadError } from '../profile.ts';

const months = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const amazonOrigin = 'https://www.amazon.com';

function purchaseDate(value: string) {
  const match = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(value);
  if (!match) throw new ReadError('unexpected_layout');
  const [, month, day, year] = match;
  const monthNumber = months.indexOf(month) + 1;
  if (!monthNumber) throw new ReadError('unexpected_layout');
  const iso = year + '-' + String(monthNumber).padStart(2, '0') + '-' + day.padStart(2, '0');
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== iso) {
    throw new ReadError('unexpected_layout');
  }
  return iso;
}

function total(value: string | null) {
  if (value === null) return { amountMinor: null, currency: null };
  const match = /^\$(\d+|\d{1,3}(?:,\d{3})+)\.(\d{2})$/.exec(value);
  if (!match) return { amountMinor: null, currency: null };
  const amountMinor = Number(match[1].replaceAll(',', '') + match[2]);
  return Number.isSafeInteger(amountMinor)
    ? { amountMinor, currency: 'USD' as const }
    : { amountMinor: null, currency: null };
}

export const asinPattern = /^[A-Z0-9]{10}$/;

export function productAsin(href: string | null) {
  const link = href ? URL.parse(href, amazonOrigin) : null;
  const asin = link?.origin === amazonOrigin ? /^\/dp\/([^/]+)\/?$/.exec(link.pathname)?.[1] : undefined;
  return asin && asinPattern.test(asin) ? asin : null;
}

function quantity(value: string | null) {
  if (value === null) return 1;
  if (!/^\d{1,3}$/.test(value)) throw new ReadError('unexpected_layout');
  const parsed = Number(value);
  if (parsed < 1) throw new ReadError('unexpected_layout');
  return parsed;
}

function detailOrderId(links: string[]) {
  const ids = new Set<string>();
  for (const href of links) {
    const link = URL.parse(href, amazonOrigin);
    if (link?.origin !== amazonOrigin || link.pathname !== '/gp/your-account/order-details') continue;
    const [id, ...duplicates] = link.searchParams.getAll('orderID');
    if (id && !duplicates.length && orderPattern.test(id)) ids.add(id);
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

// Read the rendered page only. Authenticated navigation and account verification belong to the caller.
export async function parseUsOrderHistory(page: Page) {
  const cards = await page.locator('.order-card').evaluateAll(elements => elements.map(card => {
    const fields = Array.from(card.querySelectorAll('.order-header__header-list-item'));
    function field(label: string) {
      const row = fields.find(element => element.textContent?.trim().toLowerCase().startsWith(label));
      return row?.querySelector('.aok-break-word')?.textContent?.trim() ?? null;
    }
    return {
      orderId: card.querySelector('.yohtmlc-order-id span[dir="ltr"]')?.textContent?.trim(),
      date: field('order placed'),
      total: field('total'),
      links: Array.from(card.querySelectorAll('a[href*="orderID="]'), element => element.getAttribute('href') ?? ''),
      items: Array.from(card.querySelectorAll('.item-box'), item => {
        const title = item.querySelector('.yohtmlc-product-title');
        return {
          title: title?.textContent?.replace(/\s+/g, ' ').trim() ?? null,
          href: title?.querySelector('a[href]')?.getAttribute('href') ?? null,
          quantity: item.querySelector('.product-image__qty')?.textContent?.trim() ?? null,
        };
      }),
    };
  }));
  if (!cards.length && !await page.locator('.no-orders-section').first().isVisible()) {
    throw new ReadError('unexpected_layout');
  }
  const orders = cards.map(card => {
    const orderId = card.orderId || detailOrderId(card.links);
    if (!orderId || !orderPattern.test(orderId) || !card.date) throw new ReadError('unexpected_layout');
    const items = card.items.map(item => {
      if (!item.title) throw new ReadError('unexpected_layout');
      return { title: item.title, asin: productAsin(item.href), quantity: quantity(item.quantity) };
    });
    return { orderId, purchaseDate: purchaseDate(card.date), ...total(card.total), items };
  });
  return { orders, source: 'amazon_us_order_history', observedAt: new Date().toISOString() };
}
