import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { tryLock } from 'fs-native-extensions';
import { chromium, type BrowserContext, type Page } from 'playwright';

export const aliasPattern = /^[a-z][a-z0-9-]{0,39}$/;
export const orderPattern = /^\d{3}-\d{7}-\d{7}$/;

type Account = { identity: string; emailHint?: string; profile?: string };
export class ReadError extends Error {}

export function settings() {
  const origin = new URL(process.env.AMAZON_FIXTURE_ORIGIN ?? 'http://127.0.0.1:4317');
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.href !== origin.origin + '/') {
    throw new ReadError('invalid_fixture_origin');
  }
  return {
    origin: origin.origin,
    root: process.env.AMAZON_FIXTURE_HOME ?? join(homedir(), 'Library', 'Application Support', 'Amazon MCP Fixtures'),
  };
}

async function unlockable(path: string) {
  const file = await open(path, 'a', 0o600);
  try {
    if (tryLock(file.fd)) return file;
  } catch (error) {
    await file.close();
    throw error;
  }
  await file.close();
}

export function permitted(path: string, method: string, setup: boolean) {
  if (path === '/login') return method === 'GET' || (setup && method === 'POST');
  if (method !== 'GET') return false;
  return path === '/identity' || path === '/orders' || path === '/blocked' ||
    (path.startsWith('/orders/') && orderPattern.test(path.slice(8)));
}

export async function withAccountLock<T>(root: string, alias: string, run: () => Promise<T>) {
  if (!aliasPattern.test(alias)) throw new ReadError('invalid_account');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const owner = await unlockable(join(root, alias + '.lock'));
  if (!owner) throw new ReadError('profile_busy');
  try {
    return await run();
  } finally {
    await owner.close();
  }
}

export function profileDirectory(root: string, alias: string, enrolled?: Account) {
  const profile = enrolled?.profile ?? alias;
  if (!aliasPattern.test(profile)) throw new ReadError('invalid_account');
  return join(root, profile);
}

export async function withChromeProfile<T>(
  root: string, alias: string, signal: AbortSignal,
  options: Parameters<typeof chromium.launchPersistentContext>[1],
  run: (context: BrowserContext, close: () => Promise<void>, directory: string) => Promise<T>,
  resolveDirectory = async () => profileDirectory(root, alias),
) {
  return withAccountLock(root, alias, async () => {
    let slot;
    let context: BrowserContext | undefined;
    let closing: Promise<void> | undefined;
    const close = () => closing ??= context?.close() ?? Promise.resolve();
    const abort = () => void close().catch(() => {});
    try {
      for (const index of [0, 1]) {
        slot = await unlockable(join(root, 'browser-' + index + '.slot'));
        if (slot) break;
      }
      if (!slot) throw new ReadError('browser_capacity');
      signal.throwIfAborted();
      const directory = await resolveDirectory();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      context = await chromium.launchPersistentContext(directory, {
        channel: process.platform === 'linux' ? 'chromium' : 'chrome', timeout: 15_000, serviceWorkers: 'block',
        userAgent: 'Agent/AmazonAccountMCP', ...options,
      });
      context.setDefaultTimeout(5_000);
      context.setDefaultNavigationTimeout(5_000);
      signal.addEventListener('abort', abort, { once: true });
      signal.throwIfAborted();
      return await run(context, close, directory);
    } finally {
      signal.removeEventListener('abort', abort);
      try {
        if (context) await close();
      } finally {
        await slot?.close();
      }
    }
  });
}

export async function withProfile<T>(
  alias: string, setup: boolean, signal: AbortSignal, run: (page: Page) => Promise<T>, headless = !setup,
) {
  const { root, origin } = settings();
  return withChromeProfile(root, alias, signal, { headless }, async context => {
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin || !permitted(url.pathname, request.method(), setup)) {
        await route.abort();
        return;
      }
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 5_000 });
        try {
          if (response.status() >= 300 && response.status() < 400) {
            await route.fulfill({ status: 409, body: 'Redirect blocked' });
          } else {
            await route.fulfill({ response });
          }
        } finally {
          await response.dispose();
        }
      } catch {
        await route.abort().catch(() => {});
      }
    });
    return await run(context.pages()[0] ?? await context.newPage());
  });
}

export async function visit(page: Page, path: string) {
  const response = await page.goto(settings().origin + path, { waitUntil: 'domcontentloaded' });
  switch (response?.status()) {
    case 401: throw new ReadError('sign_in_required');
    case 403: case 429: throw new ReadError('access_blocked');
    case 404: throw new ReadError('not_found');
    case 409: throw new ReadError('redirect_blocked');
    case 200: return;
    default: throw new ReadError('page_unavailable');
  }
}

export async function identity(page: Page) {
  await visit(page, '/identity');
  const marker = await page.locator('main').getAttribute('data-account-id');
  if (!marker) throw new ReadError('account_unverified');
  return createHash('sha256').update(marker).digest('hex');
}

const accountPath = (alias: string, root: string) => join(root, alias + '.json');

export async function account(alias: string, root = settings().root): Promise<Account | undefined> {
  if (!aliasPattern.test(alias)) throw new ReadError('invalid_account');
  try {
    return JSON.parse(await readFile(accountPath(alias, root), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function listAccounts(root = settings().root) {
  const files = await readdir(root).catch(error => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });
  return files.filter(file => file.endsWith('.json')).map(file => file.slice(0, -5))
    .filter(alias => aliasPattern.test(alias)).sort();
}

export async function enroll(
  alias: string,
  signal: AbortSignal,
  options: { headless?: boolean; onLoginReady?: (page: Page) => Promise<void> } = {},
) {
  await withProfile(alias, true, signal, async page => {
    const existing = await account(alias);
    if (existing) {
      const observed = await identity(page).catch(error => {
        if (error instanceof ReadError && error.message === 'sign_in_required') return null;
        throw error;
      });
      if (observed !== null) {
        if (existing.identity !== observed) throw new ReadError('account_mismatch');
        return;
      }
    }

    await visit(page, '/login');
    await options.onLoginReady?.(page);
    try {
      await page.locator('main[data-sign-in="complete"]').waitFor({ timeout: 0 });
    } catch (error) {
      if (signal.aborted || page.isClosed()) throw new ReadError('setup_cancelled');
      throw error;
    }
    const observed = await identity(page);
    signal.throwIfAborted();
    await saveAccount(alias, observed, settings().root);
  }, options.headless);
}

// Callers hold the profile lock while checking and writing its binding.
export async function saveAccount(alias: string, identity: string, root: string, emailHint?: string, profile?: string) {
  const existing = await account(alias, root);
  if (existing && existing.identity !== identity) throw new ReadError('account_mismatch');
  const next = { identity, emailHint: emailHint ?? existing?.emailHint, profile: profile ?? existing?.profile };
  if (existing && existing.emailHint === next.emailHint && existing.profile === next.profile) return;
  const path = accountPath(alias, root);
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function removeAccount(alias: string, root: string) {
  return withAccountLock(root, alias, async () => {
    const enrolled = await account(alias, root);
    if (!enrolled) return false;
    await rm(profileDirectory(root, alias, enrolled), { recursive: true, force: true });
    await rm(accountPath(alias, root));
    return true;
  });
}

export async function readAs<T>(alias: string, signal: AbortSignal, read: (page: Page) => Promise<T>) {
  const enrolled = await account(alias);
  if (!enrolled) throw new ReadError('unknown_account');
  return withProfile(alias, false, signal, async page => {
    if (await identity(page) !== enrolled.identity) throw new ReadError('account_mismatch');
    const result = await read(page);
    if (await identity(page) !== enrolled.identity) throw new ReadError('account_mismatch');
    signal.throwIfAborted();
    return result;
  });
}
