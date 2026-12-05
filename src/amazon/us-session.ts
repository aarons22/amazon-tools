import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { ReadError, withChromeProfile } from '../profile.ts';

const origin = 'https://www.amazon.com';
const orderPaths = new Set(['/your-orders/orders', '/gp/your-account/order-history']);
const root = join(homedir(), 'Library', 'Application Support', 'Amazon Account MCP');
const agent = 'Agent/AmazonAccountMCP';

export function withUsSession<T>(alias: string, signal: AbortSignal, run: (page: Page) => Promise<T>) {
  return withChromeProfile(root, alias, signal, {
    headless: false,
    userAgent: agent,
    ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'],
  }, async context => run(await context.newPage()));
}

export async function openUsOrders(page: Page) {
  const response = await page.goto(origin + '/your-orders/orders', { waitUntil: 'domcontentloaded' });
  if (response?.status() === 403 || response?.status() === 429) throw new ReadError('access_blocked');
}

export async function waitForUsOrders(page: Page, timeout: number) {
  const challenge = page.locator('form[action*="validateCaptcha"], #captchacharacters');
  const orders = page.locator('.order-card, .no-orders-section');
  await orders.or(challenge).filter({ visible: true }).first().waitFor({ timeout });
  if (await challenge.first().isVisible()) throw new ReadError('access_blocked');
  const url = new URL(page.url());
  if (url.origin !== origin || !orderPaths.has(url.pathname)) throw new ReadError('unexpected_page');
}
