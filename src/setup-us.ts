import { openUsOrders, waitForUsOrders, withUsSession } from './amazon/us-session.ts';
import { parseUsOrderHistory } from './amazon/us-order-history.ts';
import { ReadError } from './profile.ts';

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => controller.abort());
}
try {
  await withUsSession(process.argv[2] ?? '', controller.signal, async page => {
    await openUsOrders(page);
    const check = process.argv[3] === '--check';
    if (check && new URL(page.url()).pathname.startsWith('/ap/')) throw new ReadError('sign_in_required');
    if (!check) console.error('Sign in directly in Chrome. This check finishes when Your Orders is visible.');
    await waitForUsOrders(page, check ? 8_000 : 180_000);
    await parseUsOrderHistory(page);
  });
  console.error('Amazon US order history layout verified. Account identity has not been enrolled.');
} catch (error) {
  console.error(controller.signal.aborted ? 'setup_cancelled' : error instanceof ReadError ? error.message : 'orders_not_verified');
  process.exitCode = 1;
}
