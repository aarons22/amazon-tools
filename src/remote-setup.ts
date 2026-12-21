import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { Page } from 'playwright';
import { maxPasteLength, remoteKeys, setupScript } from './remote-setup-client.ts';

const html = (base: string) => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Amazon account setup</title>
<style>
:root { color-scheme: light; font: 16px/1.55 system-ui, sans-serif; color: #172536; background: #f4f6f8; }
* { box-sizing: border-box; }
body { margin: 0; }
main { max-width: 78rem; margin: auto; padding: clamp(1.25rem, 4vw, 3.5rem); }
header, form, #setup-status { max-width: 43rem; margin-inline: auto; }
h1 { font-size: clamp(2rem, 5vw, 3rem); line-height: 1.08; letter-spacing: -.045em; margin: 0; }
h2 { font-size: 1.15rem; margin: 0 0 .45rem; }
p { margin: .55rem 0; }
header p, .hint { color: #46576a; }
form { margin-block-start: 1.5rem; }
.scope { padding: 1.25rem; background: #fff; border: 1px solid #d9e0e7; border-radius: .75rem; }
ul { margin: .65rem 0 0; padding-inline-start: 1.25rem; }
li + li { margin-top: .25rem; }
code { font-size: .84em; color: #354b65; overflow-wrap: anywhere; }
.notice { margin-block: 1rem; padding: 1rem 1.25rem; background: #fff4db; border: 1px solid #dfc185; border-radius: .75rem; }
input, button { font: inherit; }
.confirm { display: flex; gap: .65rem; align-items: baseline; margin-block: 1rem; }
.confirm input { width: 1rem; height: 1rem; flex: 0 0 auto; accent-color: #174d78; }
button { padding: .7rem 1.15rem; border: 0; border-radius: .5rem; color: #fff; background: #174d78; font-weight: 650; cursor: pointer; }
button:hover { background: #103b5e; }
button:disabled { opacity: .65; cursor: not-allowed; }
:focus-visible { outline: 3px solid #286d9f; outline-offset: 3px; }
#setup-status { margin-block: 1rem; }
#setup-status:not(:empty) { padding: .75rem 1rem; border: 1px solid #a9c8de; border-radius: .5rem; background: #e8f1f8; }
#sign-in { margin-block-start: 1.5rem; }
img:not([hidden]) { display: block; width: 100%; touch-action: none; border: 1px solid #8192a5; border-radius: .5rem; }
#remote-keyboard { position: fixed; inset: auto auto 0 0; width: 1px; height: 1px; opacity: 0; font-size: 16px; }
#open-keyboard { margin-block: .5rem; }
</style>
<main>
  <header>
    <h1>Connect your Amazon account</h1>
    <p>Sign in to Amazon so your MCP client can look up orders and payments on your behalf.</p>
  </header>
  <form hidden>
    <section class="scope" aria-labelledby="scope-heading">
      <h2 id="scope-heading">What the connector can read</h2>
      <ul>
        <li>Enrolled accounts <code>list_accounts</code></li>
        <li>Order history <code>list_orders</code></li>
        <li>Order details and shipment status <code>get_order</code></li>
        <li>Payment history <code>list_transactions</code></li>
        <li>Refunds <code>find_refunds</code></li>
      </ul>
      <p>The service also checks your Amazon profile to verify the account. Its Amazon tools are read-only and do not place orders, change settings, or access unrelated parts of your account. You can remove a saved connection through your MCP client.</p>
    </section>
    <section class="notice" aria-labelledby="session-heading">
      <h2 id="session-heading">Before you sign in</h2>
      <p>Chrome saves a signed-in Amazon session on the host. If Chrome remembers one email from sign-in, the service saves it as an unverified hint and shares it with your MCP client as the account display name. Anyone who gains access to that session could use it for broader access to your account, including actions beyond the connector’s read-only tools.</p>
      <p>This service is provided as-is, without warranties. Use it at your own risk. To the extent permitted by law, the operator disclaims liability for losses arising from your use of the service.</p>
    </section>
    <label class="confirm"><input type="checkbox" name="acknowledged" required> <span>I understand what the service reads and the risks of saving my Amazon session.</span></label>
    <button disabled>Connect Amazon</button>
  </form>
  <p id="setup-status" role="status"></p>
  <section id="sign-in" hidden aria-labelledby="sign-in-heading">
    <h2 id="sign-in-heading">Sign in to Amazon</h2>
    <p class="hint">Enter your credentials and any verification code in the remote browser below.</p>
    <button id="open-keyboard" type="button" hidden>Open keyboard</button>
    <textarea id="remote-keyboard" tabindex="-1" aria-label="Type into the selected Amazon field" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
  </section>
</main>
<script src="${base}/setup.js" defer></script></html>`;



export function remoteSetupHeaders(res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
}

export function serveRemoteSetupPage(path: string, base: string, res: ServerResponse) {
  res.setHeader('Content-Type', path === '/setup.js' ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8');
  res.end(path === '/setup.js' ? setupScript : html(base));
}

export const end = (res: ServerResponse, status: number) => { res.statusCode = status; res.end(); };

async function probePage(page: Page, observe: (event: string) => void, x?: number, y?: number) {
  try {
    const summary = await Promise.race([
      page.evaluate(point => {
        const w = window as typeof window & { pilotSeen?: string[] };
        if (!w.pilotSeen) {
          w.pilotSeen = [];
          for (const type of ['keydown', 'beforeinput', 'mousedown', 'pointerdown', 'click', 'submit']) {
            window.addEventListener(type, event => {
              setTimeout(() => w.pilotSeen!.push(type + (event.isTrusted ? '' : '(untrusted)') +
                (event.defaultPrevented ? '(prevented)' : '')), 0);
            }, true);
          }
        }
        const seen = w.pilotSeen.splice(0).filter(type => type !== 'beforeinput').join(',') || 'none';
        const field = document.activeElement instanceof HTMLInputElement ? document.activeElement.value.length : -1;
        const name = (el: Element | null) => el ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
          (el.getAttribute('type') ? '[' + el.getAttribute('type') + ']' : '') : '-';
        const hit = point ? document.elementFromPoint(point[0], point[1]) : null;
        const modal = [...document.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"]')]
          .filter(el => (el as HTMLElement).offsetParent !== null).length;
        return 'active ' + name(document.activeElement) + (point ? ' hit ' + name(hit) : '') +
          ' modals ' + modal + ' len ' + field + ' seen ' + seen;
      }, x === undefined || y === undefined ? null : [x, y]),
      new Promise<string>(resolve => setTimeout(() => resolve('page did not answer within 2s'), 2_000)),
    ]);
    observe('  ' + summary);
  } catch (error) {
    observe('  probe failed ' + (error instanceof Error ? error.name : typeof error));
  }
}

export function remoteBrowser(
  page: Page, origin: string, active: () => boolean, touch = false, observe?: (event: string) => void,
) {
  let inputPending = false;
  let framePending = false;
  return async (path: string, req: IncomingMessage, res: ServerResponse) => {
    if (!active()) return end(res, 409);
    if (req.method === 'GET' && path === '/frame') {
      if (framePending) return end(res, 429);
      framePending = true;
      try {
        const frame = await page.screenshot({ type: 'jpeg', quality: 75, caret: 'initial', timeout: 8_000 });
        if (!active()) return end(res, 409);
        res.setHeader('Content-Type', 'image/jpeg');
        return res.end(frame);
      } catch (error) {
        if (!active()) return end(res, 409);
        if (process.env.AMAZON_MCP_PILOT === '1') {
          console.warn(error instanceof Error && error.name === 'TimeoutError'
            ? 'Pilot browser frame timed out'
            : 'Pilot browser frame failed');
        }
        return end(res, 503);
      } finally {
        framePending = false;
      }
    }
    if (req.method !== 'POST' || path !== '/input') return end(res, 404);
    if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') return end(res, 403);
    if (inputPending) return end(res, 429);
    inputPending = true;
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 7_000) return end(res, 413);
        chunks.push(chunk);
      }
      const event = JSON.parse(Buffer.concat(chunks).toString());
      if (!active()) { observe?.('input after session ended'); return end(res, 409); }
      if (!event || typeof event !== 'object') return end(res, 400);
      if (typeof event.key === 'string' && remoteKeys.has(event.key)) {
        observe?.('key ' + event.key);
        await page.keyboard.press(event.shift === true ? 'Shift+' + event.key : event.key);
      } else if (typeof event.key === 'string' && [...event.key].length === 1) {
        await page.keyboard.insertText(event.key);
      } else if (typeof event.text === 'string' && event.text.length > 0 && event.text.length <= maxPasteLength) {
        observe?.('text ' + event.text.length + ' chars');
        await page.keyboard.insertText(event.text);
      } else if (Number.isFinite(event.scroll) && Math.abs(event.scroll) <= 600) {
        await page.mouse.wheel(0, event.scroll);
      } else if (Number.isFinite(event.x) && Number.isFinite(event.y) &&
        event.x >= 0 && event.x < 1 && event.y >= 0 && event.y < 1) {
        const viewport = page.viewportSize();
        if (!viewport) return end(res, 409);
        const x = event.x * viewport.width;
        const y = event.y * viewport.height;
        observe?.((touch ? 'tap ' : 'click ') + Math.round(x) + ',' + Math.round(y) + ' of ' + viewport.width + 'x' + viewport.height);
        if (touch) await page.touchscreen.tap(x, y);
        else await page.mouse.click(x, y);
        if (observe) await probePage(page, observe, x, y);
      } else {
        return end(res, 400);
      }
      if (observe && typeof event.key === 'string' && remoteKeys.has(event.key)) await probePage(page, observe);
      return end(res, 204);
    } finally {
      inputPending = false;
    }
  };
}

export async function withRemoteSetup<T>(
  page: Page, verify: () => Promise<T>, port: number, showLink = (url: string) => console.error(url),
) {
  const token = randomBytes(32).toString('base64url');
  let origin = '';
  let active = true;
  let browser: ReturnType<typeof remoteBrowser>;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    remoteSetupHeaders(res);
    if (!origin || req.headers.host !== new URL(origin).host) return end(res, 403);
    if (req.method === 'GET' && (req.url === '/' || req.url === '/setup.js')) {
      return serveRemoteSetupPage(req.url, '', res);
    }
    if (req.headers.authorization !== 'Bearer ' + token) return end(res, 403);
    void browser(req.url ?? '', req, res).catch(() => end(res, active ? 400 : 409));
  });

  server.listen(port, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('setup_listener_failed');
    origin = 'http://127.0.0.1:' + address.port;
    browser = remoteBrowser(page, origin, () => active);
    showLink(origin + '/#' + token);
    return await verify();
  } finally {
    active = false;
    server.close();
    server.closeAllConnections();
  }
}
