import type { Page } from 'playwright';
import { z } from 'zod';
import { ReadError } from '../profile.ts';
import { displayedDate, usdMinor } from './us-money.ts';

export const transactionsPath = '/cpe/yourpayments/transactions';
export const transactionsApi = 'https://www.amazon.com/payments-portal/data/iris/live/v1/data/manage/get-transactions';
const orderRef = /^[A-Za-z0-9-]{1,64}$/;
const key = z.string().min(1).max(4096);

const transaction = z.object({
  formattedAmount: z.string(),
  formattedDate: z.string(),
  orderData: z.array(z.object({ orderDisplayString: z.string() })).default([]),
  statementDescriptor: z.string().nullish(),
  statusInfo: z.object({ label: z.string() }),
  transactionFilterTags: z.array(z.string()).default([]),
  paymentMethodDisplayStringData: z.object({ paymentMethodName: z.string().nullish() }).nullish(),
});

const firstPage = z.object({
  props: z.object({
    pageProps: z.object({
      token: z.string().min(1).max(8192),
      request: z.object({ applicationInstanceTraceId: z.string().max(256), widgetName: z.string().max(256) }),
      manageWalletRequest: z.object({
        requestContext: z.object({ traceInfo: z.object({ requestId: z.string().max(256) }) }),
      }),
      state: z.object({
        transactionResponseState: z.object({
          visibleTransactionResponse: z.object({ transactionList: z.array(transaction) }),
          hasMore: z.boolean(),
          lastEvaluatedPageKey: key.nullish(),
        }),
      }),
    }),
  }),
});

const nextPage = z.object({
  displayResponse: z.object({ transactionsList: z.array(transaction), lastEvaluatedKey: key.nullish() }),
});

export type TransactionSession = { token: string; requestTraceId: string; applicationInstanceTraceId: string; widgetName: string };

function checked<T>(schema: z.ZodType<T>, data: unknown) {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new ReadError('unexpected_layout');
  return parsed.data;
}

// Keep the displayed facts that link a payment to orders. Card digits are never returned.
function normalize(row: z.infer<typeof transaction>) {
  const orderRefs = row.orderData.map(order => {
    const ref = /^Order #\s*(\S+)$/.exec(order.orderDisplayString.trim())?.[1];
    if (!ref || !orderRef.test(ref)) throw new ReadError('unexpected_layout');
    return ref;
  });
  const status = row.statusInfo.label.trim();
  return {
    date: displayedDate(row.formattedDate),
    amountMinor: usdMinor(row.formattedAmount),
    currency: 'USD' as const,
    status,
    isRefund: row.transactionFilterTags.includes('REFUND') || status === 'Refunded',
    orderRefs,
    merchant: row.statementDescriptor?.trim() || null,
    paymentMethod: row.paymentMethodDisplayStringData?.paymentMethodName?.trim() || null,
  };
}

export type Transaction = ReturnType<typeof normalize>;

// Caller has already navigated to transactionsPath with JavaScript disabled.
export async function parseTransactionsPage(page: Page) {
  const script = await page.locator('script#__NEXT_DATA__').first().textContent().catch(() => null);
  if (!script) throw new ReadError('unexpected_layout');
  let data: unknown;
  try { data = JSON.parse(script); } catch { throw new ReadError('unexpected_layout'); }
  const props = checked(firstPage, data).props.pageProps;
  const state = props.state.transactionResponseState;
  return {
    session: {
      token: props.token,
      requestTraceId: props.manageWalletRequest.requestContext.traceInfo.requestId,
      applicationInstanceTraceId: props.request.applicationInstanceTraceId,
      widgetName: props.request.widgetName,
    } satisfies TransactionSession,
    transactions: state.visibleTransactionResponse.transactionList.map(normalize),
    nextKey: state.hasMore ? state.lastEvaluatedPageKey ?? null : null,
  };
}

// The single non-GET request this service makes: the read-only page fetch that the transactions page itself issues.
export async function fetchTransactionsAfter(page: Page, session: TransactionSession, exclusiveStartKey: string, userAgent: string) {
  const response = await page.request.post(transactionsApi, {
    maxRedirects: 0,
    timeout: 10_000,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      origin: 'https://www.amazon.com',
      referer: 'https://www.amazon.com' + transactionsPath,
      'x-amzn-upx-token': session.token,
    },
    data: {
      type: 'GetTransactions',
      locale: 'en_US',
      surfaceInfo: { surfaceType: 'desktop', clientApplicationType: 'browser', surfaceFeatures: [], userAgent },
      requestTraceId: session.requestTraceId,
      applicationInstanceTraceId: session.applicationInstanceTraceId,
      transactionsViewRequest: { filtersControls: { includeFilters: true } },
      exclusiveStartKey,
      widgetName: session.widgetName,
    },
  });
  try {
    const status = response.status();
    if (status === 401) throw new ReadError('sign_in_required');
    if (status === 403 || status === 429) throw new ReadError('access_blocked');
    if (status !== 200 || !response.headers()['content-type']?.startsWith('application/json')) throw new ReadError('page_unavailable');
    let body: unknown;
    try { body = await response.json(); } catch { throw new ReadError('unexpected_layout'); }
    const display = checked(nextPage, body).displayResponse;
    return { transactions: display.transactionsList.map(normalize), nextKey: display.lastEvaluatedKey ?? null };
  } finally {
    await response.dispose();
  }
}
