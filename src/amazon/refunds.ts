import type { Page } from 'playwright';
import { orderDetail, ordersPage, type Window } from './orders.ts';
import { ReadError } from '../profile.ts';

export async function refundPage(page: Page, purchaseWindow: Window, refundWindow: Window, amountMinor: number | undefined, offset: number) {
  const batch = await ordersPage(page, purchaseWindow, offset);
  const refunds = [];
  const unavailableOrders: string[] = [];
  for (const order of batch.orders) {
    try {
      const detail = await orderDetail(page, order.orderId);
      refunds.push(...detail.refunds.filter(event =>
        (event.issueDate === null || (event.issueDate >= refundWindow.from && event.issueDate <= refundWindow.to)) &&
        (amountMinor === undefined || event.amountMinor === amountMinor),
      ));
    } catch (error) {
      if (!(error instanceof ReadError) || !['unexpected_layout', 'not_found', 'page_unavailable'].includes(error.message)) throw error;
      unavailableOrders.push(order.orderId);
    }
  }
  return {
    refunds, next: batch.next, retry: unavailableOrders.length ? offset : null,
    coverage: {
      source: 'synthetic_order_detail', purchaseWindow, refundWindow,
      searchedOrderIds: batch.orders.map(order => order.orderId).filter(id => !unavailableOrders.includes(id)),
      unavailableOrders, morePurchasePages: batch.next !== null,
      completeRefundDateCoverage: false,
    },
  };
}
