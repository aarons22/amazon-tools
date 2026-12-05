import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { displayedDate, usdMinor } from '../src/amazon/us-money.ts';
import { parseUsOrderDetail } from '../src/amazon/us-order-detail.ts';
import { parseTransactionsPage } from '../src/amazon/us-transactions.ts';

const id = '111-1111111-1111111';
const component = (name: string, html: string) => `<div data-component="${name}">${html}</div>`;
const price = (value: string) => `<span><span>${value}</span><span aria-hidden="true">${value}</span></span>`;
const item = (title: string, asin: string, value: string, quantity = '') => `<div>
  ${component('itemTitle', `<div><a href="/dp/${asin}?ref_=x">${title}</a></div>`)}
  ${component('orderedMerchant', 'Sold by: Example Seller')}
  ${component('quantity', `<span>${quantity}</span>`)}
  ${component('unitPrice', price(value))}</div>`;
const shipment = (heading: string, detail: string, items: string) => `<div>
  ${component('shipmentStatus', `<div><div><h4><span>${heading}</span></h4></div><div><span>${detail}</span></div></div>`)}
  ${component('purchasedItems', items)}</div>`;
const row = (label: string, value: string) => `<li><span><div><div><span>${label}</span></div><div><span>${value}</span></div></div></span></li>`;

const detail = (orderId = id) => `
  ${component('orderDate', 'September 1, 2026')}
  ${component('orderId', orderId)}
  ${component('orderSummary', `<div>Ship to Private Person, 1 Secret St</div><div>Payment method Example Card •••• 4321</div>
    ${component('chargeSummary', `<ul>${row('Item(s) Subtotal:', '$1,020.00') + row('Free Shipping:', '-$2.99') +
      row('Grand Total:', '$1,100.40') + row('Refund Total', '$25.00')}</ul>`)}`)}
  ${component('shipments', shipment('Delivered September 3', 'Left at the door.',
    item('Furnace Filter &amp; Frame', 'B000000001', '$995.00', '2')) +
    shipment('Refunded', 'There\'s no need to return your item. Your refund has been issued.',
      item('Gift wrap', 'B000000002', '$25.00')))}`;

test('parse order detail without reading ship-to or payment blocks', { timeout: 20_000 }, async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false });
    await page.setContent(detail());
    const order = await parseUsOrderDetail(page, id);
    assert.deepEqual({ ...order, observedAt: undefined }, {
      orderId: id, purchaseDate: '2026-09-01', currency: 'USD', grandTotalMinor: 110040, refundTotalMinor: 2500,
      charges: [
        { label: 'Item(s) Subtotal', amountMinor: 102000 },
        { label: 'Free Shipping', amountMinor: -299 },
        { label: 'Grand Total', amountMinor: 110040 },
        { label: 'Refund Total', amountMinor: 2500 },
      ],
      shipments: [
        {
          status: 'Delivered September 3', statusDetail: 'Left at the door.',
          items: [{ title: 'Furnace Filter & Frame', asin: 'B000000001', seller: 'Example Seller', quantity: 2, unitPriceMinor: 99500 }],
        },
        {
          status: 'Refunded', statusDetail: 'There\'s no need to return your item. Your refund has been issued.',
          items: [{ title: 'Gift wrap', asin: 'B000000002', seller: 'Example Seller', quantity: 1, unitPriceMinor: 2500 }],
        },
      ],
      source: 'amazon_us_order_detail', observedAt: undefined,
    });
    assert.doesNotMatch(JSON.stringify(order), /Secret|4321|Private/);

    await page.setContent(detail('222-2222222-2222222'));
    await assert.rejects(parseUsOrderDetail(page, id), /unexpected_layout/);
    await page.setContent(detail().replace('$995.00', '$995'));
    await assert.rejects(parseUsOrderDetail(page, id), /unexpected_layout/);
    await page.setContent('<p>Sign in</p>');
    await assert.rejects(parseUsOrderDetail(page, id), /unexpected_layout/);
  } finally {
    await browser.close();
  }
});

test('parse payment history refunds without card digits', { timeout: 20_000 }, async () => {
  const transaction = (date: string, amount: string, label: string, ref: string, tags: string[] = []) => ({
    formattedAmount: amount, formattedDate: date, statementDescriptor: 'AMZN Mktp US',
    orderData: [{ orderDisplayString: 'Order #' + ref, orderDetailsUrl: 'https://www.amazon.com/x' }],
    statusInfo: { status: 'Approved', label, amountDetailsStatusType: 'Charge' }, transactionFilterTags: tags,
    paymentMethodDisplayStringData: { paymentMethodName: 'Example Card', paymentMethodNumber: { prefix: '••••', lastDigits: '4321' } },
  });
  const data = (list: unknown[]) => ({
    props: {
      pageProps: {
        token: 'token', request: { applicationInstanceTraceId: 'app', widgetName: 'widget' },
        manageWalletRequest: { requestContext: { traceInfo: { requestId: 'trace' } } },
        state: { transactionResponseState: { visibleTransactionResponse: { transactionList: list }, hasMore: true, lastEvaluatedPageKey: 'next' } },
      },
    },
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false });
    const load = (value: unknown) => page.setContent(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(value)}</script>`);
    await load(data([
      transaction('Nov 25, 2026', '+$9.69', 'Refunded', id, ['REFUND']),
      transaction('Nov 23, 2026', '-$1,038.21', 'Charged', '673fca12-5cd0-4cd0-b5c4-3c9f1d46df64'),
    ]));
    const parsed = await parseTransactionsPage(page);
    assert.deepEqual(parsed.session, { token: 'token', requestTraceId: 'trace', applicationInstanceTraceId: 'app', widgetName: 'widget' });
    assert.equal(parsed.nextKey, 'next');
    assert.deepEqual(parsed.transactions, [
      { date: '2026-11-25', amountMinor: 969, currency: 'USD', status: 'Refunded', isRefund: true, orderRefs: [id], merchant: 'AMZN Mktp US', paymentMethod: 'Example Card' },
      { date: '2026-11-23', amountMinor: -103821, currency: 'USD', status: 'Charged', isRefund: false, orderRefs: ['673fca12-5cd0-4cd0-b5c4-3c9f1d46df64'], merchant: 'AMZN Mktp US', paymentMethod: 'Example Card' },
    ]);
    assert.doesNotMatch(JSON.stringify(parsed.transactions), /4321/);

    for (const bad of [
      data([transaction('Nov 31, 2026', '+$1.00', 'Refunded', id)]),
      data([transaction('Nov 25, 2026', '+$1', 'Refunded', id)]),
      data([transaction('Nov 25, 2026', '+$1.00', 'Refunded', '../../etc')]),
      { props: {} },
    ]) {
      await load(bad);
      await assert.rejects(parseTransactionsPage(page), /unexpected_layout/);
    }
  } finally {
    await browser.close();
  }
});

test('displayed money and dates', () => {
  assert.equal(usdMinor('+$9.69'), 969);
  assert.equal(usdMinor('-$0.00'), 0);
  assert.equal(displayedDate('Sep 3, 2026'), '2026-09-03');
  assert.equal(displayedDate('September 3, 2026'), '2026-09-03');
  for (const value of ['$1.2', '9.69', '$1,23.00']) assert.throws(() => usdMinor(value), /unexpected_layout/);
  for (const value of ['Sept 3, 2026', 'Feb 29, 2026', '2026-09-03']) assert.throws(() => displayedDate(value), /unexpected_layout/);
});
