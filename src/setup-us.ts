import { saveUsEnrollment } from './amazon/us-enrollment.ts';
import { withRemoteSetup } from './remote-setup.ts';
import { declinePasskeyPrompts, openUsOrders, usIdentity, usRoot, waitForUsOrders, withUsSession } from './amazon/us-session.ts';
import { parseUsOrderHistory } from './amazon/us-order-history.ts';
import { account, ReadError } from './profile.ts';

const controller = new AbortController();
const alias = process.argv[2] ?? '';
const check = process.argv[3] === '--check';
const remote = process.argv[3] === '--remote';
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => controller.abort());
}
try {
  await withUsSession(alias, controller.signal, async (page, closeChrome, directory) => {
    if (remote) await declinePasskeyPrompts(page);
    await openUsOrders(page);
    if (check && new URL(page.url()).pathname.startsWith('/ap/')) throw new ReadError('sign_in_required');
    if (!check && !remote) console.error('Sign in directly in Chrome. Setup finishes after verifying Your Orders.');
    if (remote) {
      console.error('Open the temporary link through an SSH port forward to host port 4318.');
      await withRemoteSetup(page, () => waitForUsOrders(page, 180_000), 4318);
    } else {
      await waitForUsOrders(page, check ? 8_000 : 180_000);
    }
    await parseUsOrderHistory(page);
    const identity = await usIdentity(page);
    controller.signal.throwIfAborted();
    if (check) {
      const enrolled = await account(alias, usRoot);
      if (!enrolled) throw new ReadError('account_not_enrolled');
      if (enrolled.identity !== identity) throw new ReadError('account_mismatch');
    } else {
      await saveUsEnrollment(alias, identity, controller.signal, closeChrome, directory);
    }
  }, false, remote);
  console.error(check ? 'Amazon US account verified.' : 'Amazon US account enrolled.');
} catch (error) {
  console.error(controller.signal.aborted ? 'setup_cancelled' : error instanceof ReadError ? error.message : 'orders_not_verified');
  process.exitCode = 1;
}
