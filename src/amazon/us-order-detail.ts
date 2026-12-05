import type { Page } from 'playwright';
import { orderPattern, ReadError } from '../profile.ts';
import { displayedDate, usdMinor } from './us-money.ts';
import { productAsin } from './us-order-history.ts';

const clean = (value: string | null | undefined) => value?.replace(/\s+/g, ' ').trim() || null;

// Read the rendered order detail page. The ship-to and payment blocks are never read.
export async function parseUsOrderDetail(page: Page, orderId: string) {
  const raw = await page.evaluate(() => {
    const text = (element: Element | null | undefined) => (element as HTMLElement | null | undefined)?.innerText ?? null;
    const component = (root: ParentNode, name: string) => Array.from(root.querySelectorAll(`[data-component="${name}"]`));
    return {
      orderIds: component(document, 'orderId').map(text),
      dates: component(document, 'orderDate').map(text),
      charges: component(document, 'chargeSummary').flatMap(summary =>
        Array.from(summary.querySelectorAll('li'), row => text(row))),
      shipments: component(document, 'shipments').flatMap(group =>
        component(group, 'shipmentStatus').map(status => {
          let container = status.parentElement;
          while (container && !container.querySelector('[data-component="purchasedItems"]')) container = container.parentElement;
          return {
            heading: text(status.querySelector('h4')),
            detail: text(status.querySelector('h4')?.parentElement?.nextElementSibling),
            items: component(container?.querySelector('[data-component="purchasedItems"]') ?? document.createElement('div'), 'itemTitle')
              .map(title => {
                let item = title.parentElement;
                while (item && !item.querySelector('[data-component="unitPrice"]')) item = item.parentElement;
                return {
                  title: text(title),
                  href: title.querySelector('a[href]')?.getAttribute('href') ?? null,
                  seller: text(item?.querySelector('[data-component="orderedMerchant"]')),
                  quantity: text(item?.querySelector('[data-component="quantity"]')),
                  unitPrice: text(item?.querySelector('[data-component="unitPrice"] span:not([aria-hidden]):not(:has(span))')),
                };
              }),
          };
        })),
    };
  });

  const ids = raw.orderIds.map(clean);
  if (ids.length !== 1 || ids[0] !== orderId || !orderPattern.test(orderId)) throw new ReadError('unexpected_layout');
  if (raw.dates.length !== 1 || !raw.dates[0]) throw new ReadError('unexpected_layout');

  const charges = raw.charges.flatMap(row => {
    const match = /^(.+?):?\s+([+-]?\$[\d,]+\.\d{2})$/.exec(clean(row) ?? '');
    return match ? [{ label: match[1].trim(), amountMinor: usdMinor(match[2]) }] : [];
  });
  const charge = (label: RegExp) => charges.find(row => label.test(row.label))?.amountMinor ?? null;

  if (!raw.shipments.length) throw new ReadError('unexpected_layout');
  const shipments = raw.shipments.map(shipment => {
    if (!shipment.items.length) throw new ReadError('unexpected_layout');
    return {
      status: clean(shipment.heading),
      statusDetail: clean(shipment.detail),
      items: shipment.items.map(item => {
        const title = clean(item.title);
        const quantity = clean(item.quantity);
        if (!title || (quantity !== null && !/^\d{1,3}$/.test(quantity))) throw new ReadError('unexpected_layout');
        const unitPrice = clean(item.unitPrice);
        return {
          title,
          asin: productAsin(item.href),
          seller: clean(item.seller)?.replace(/^Sold by:\s*/, '') ?? null,
          quantity: quantity === null ? 1 : Number(quantity),
          unitPriceMinor: unitPrice === null ? null : usdMinor(unitPrice),
        };
      }),
    };
  });

  return {
    orderId,
    purchaseDate: displayedDate(clean(raw.dates[0])!),
    currency: 'USD' as const,
    grandTotalMinor: charge(/^Grand Total$/i),
    refundTotalMinor: charge(/^Refund Total$/i),
    charges,
    shipments,
    source: 'amazon_us_order_detail',
    observedAt: new Date().toISOString(),
  };
}
