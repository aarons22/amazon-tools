// Runs the Cloudflare container's remote Amazon sign-in on this machine for debugging.
// Start it with `npm run debug:setup`, which runs this inside the same Linux image with a
// throwaway profile. Nothing is saved after the container exits.
import { isAbsolute } from 'node:path';
import { withRemoteSetup } from './remote-setup.ts';
import { declinePasskeyPrompts, openUsOrders, usIdentity, usRoot, waitForUsOrders, withUsSession } from './amazon/us-session.ts';
import { parseUsOrderHistory } from './amazon/us-order-history.ts';
import { ReadError } from './profile.ts';

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => controller.abort());
}
try {
  if (!isAbsolute(usRoot)) throw new ReadError('invalid_profile_root');
  await withUsSession('debug', controller.signal, async page => {
    await declinePasskeyPrompts(page);
    await openUsOrders(page);
    await withRemoteSetup(page, () => waitForUsOrders(page, 180_000), 4318);
    await parseUsOrderHistory(page);
    await usIdentity(page);
  });
  console.error('Amazon sign-in verified. Your Orders loaded.');
} catch (error) {
  console.error(controller.signal.aborted ? 'setup_cancelled' : error instanceof ReadError ? error.message : 'orders_not_verified');
  process.exitCode = 1;
}
