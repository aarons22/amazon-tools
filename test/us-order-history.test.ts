import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { parseUsOrderHistory } from '../src/amazon/us-order-history.ts';
import { isUsReadUrl } from '../src/amazon/us-session.ts';

test('parse US order cards from synthetic storefront markup', { timeout: 20_000 }, async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const header = (date: string, total: string) => `
      <div class="order-header__header-list-item">Total <span class="aok-break-word">${total}</span></div>
      <div class="order-header__header-list-item">Order placed <span class="aok-break-word">${date}</span></div>`;
    const order = (date: string, total: string, identity: string) =>
      `<article class="order-card">${header(date, total)}${identity}</article>`;
    const primary = '<p class="yohtmlc-order-id">Order # <span dir="ltr">111-1111111-1111111</span></p>';
    const details = '<a href="/gp/your-account/order-details?orderID=222-2222222-2222222">Order Details</a>';
    const item = (title: string, href: string, qty = '') => `
      <div class="item-box"><div class="product-image"><a href="${href}"><img alt=""></a>${qty}</div>
        <div class="yohtmlc-product-title"><a href="${href}">
          ${title}
        </a></div></div>`;
    const items = item('Furnace Filter 16x25x1 &amp; More', '/dp/B000000001?ref=ppx_yo2ov_dt_b_fed_asin_title',
      '<span class="product-image__qty">3</span>') + item('Gift card', '/gp/product/not-a-dp');

    await page.setContent(order('September 1, 2026', '$1,234.05', primary + items) +
      order('December 5, 2026', 'Unavailable', details));
    assert.deepEqual((await parseUsOrderHistory(page)).orders, [
      {
        orderId: '111-1111111-1111111', purchaseDate: '2026-09-01', amountMinor: 123405, currency: 'USD',
        items: [
          { title: 'Furnace Filter 16x25x1 & More', asin: 'B000000001', quantity: 3 },
          { title: 'Gift card', asin: null, quantity: 1 },
        ],
      },
      { orderId: '222-2222222-2222222', purchaseDate: '2026-12-05', amountMinor: null, currency: null, items: [] },
    ]);

    await page.setContent('<p class="no-orders-section">No orders in this period.</p>');
    assert.deepEqual((await parseUsOrderHistory(page)).orders, []);

    for (const html of [
      '<p>Sign in</p>',
      order('February 30, 2026', '$1.01', primary),
      order('December 5, 2026', '$1.01', details.replace('/gp/your-account/', 'https://example.invalid/gp/your-account/')),
      order('December 5, 2026', '$1.01', details.replace('order-details', 'cancel-order')),
      order('December 5, 2026', '$1.01', primary + '<div class="item-box"><div class="yohtmlc-product-title"> </div></div>'),
      order('December 5, 2026', '$1.01', primary + item('Thing', '/dp/B000000001', '<span class="product-image__qty">two</span>')),
    ]) {
      await page.setContent(html);
      await assert.rejects(parseUsOrderHistory(page), /unexpected_layout/);
    }
  } finally {
    await browser.close();
  }
});

test('live navigation allows only Amazon history and own-profile routes', () => {
  for (const url of [
    'https://www.amazon.com/your-orders/orders?timeFilter=year-2026&page=1',
    'https://www.amazon.com/gp/profile',
    'https://www.amazon.com/gp/profile/amzn1.account.EXAMPLE',
    'https://www.amazon.com/gp/your-account/order-details?orderID=111-1111111-1111111',
    'https://www.amazon.com/gp/your-account/order-details?orderID=111-1111111-1111111&ref_=x',
    'https://www.amazon.com/cpe/yourpayments/transactions',
    'https://www.amazon.com/s?k=ps5+controller',
  ]) assert(isUsReadUrl(new URL(url)));

  for (const url of [
    'https://www.amazon.com/your-orders/orders/cancel',
    'https://www.amazon.com/ap/signin',
    'https://www.amazon.com/gp/css/homepage.html',
    'https://www.amazon.com.example.org/your-orders/orders',
    'https://example@www.amazon.com/your-orders/orders',
    'http://www.amazon.com/your-orders/orders',
    'https://www.amazon.com/gp/your-account/order-details?orderID=111-1111111-1111111&orderID=222-2222222-2222222',
    'https://www.amazon.com/gp/your-account/order-details?orderID=111-1111111-1111111&action=cancel',
    'https://www.amazon.com/gp/your-account/order-details?orderID=bad',
    'https://www.amazon.com/gp/css/summary/edit.html?orderID=111-1111111-1111111',
    'https://www.amazon.com/payments-portal/data/iris/live/v1/data/manage/get-transactions',
    'https://www.amazon.com/s?k=a&k=b',
    'https://www.amazon.com/s?k=ps5&i=videogames',
    'https://www.amazon.com/s',
  ]) assert(!isUsReadUrl(new URL(url)));
});
