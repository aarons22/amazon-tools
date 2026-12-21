import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { Page } from 'playwright';

const maxPasteLength = 1024;
const script = String.raw`
const base = location.pathname === '/setup' ? '/setup' : '';
const storageKey = 'amazon-setup-session';
let token = base ? sessionStorage.getItem(storageKey) : location.hash.slice(1);
history.replaceState(null, '', base || '/');
const form = document.querySelector('form');
form.hidden = !base || Boolean(token);
form.addEventListener('submit', async event => {
  event.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const response = await fetch(base + '/start', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({alias: form.elements.alias.value}),
      redirect: 'manual',
    });
    if (!response.ok) {
      const messages = {
        400: 'Use a lowercase alias with letters, numbers, or hyphens.',
        401: 'Your setup authorization expired. Reload this page to sign in again.',
        403: 'The setup request was rejected (403). Reload the setup page and try again.',
        409: 'An enrollment is already running. Return to its tab or try again in about three minutes.',
      };
      status.textContent = response.type === 'opaqueredirect'
        ? 'Cloudflare Access requires sign-in. Reload this page and try again.'
        : messages[response.status] || 'Could not start setup (HTTP ' + response.status + ').';
      button.disabled = false;
      return;
    }
    token = (await response.json()).token;
    sessionStorage.setItem(storageKey, token);
    form.hidden = true;
    status.textContent = 'Click inside the remote browser to sign in.';
    refresh();
  } catch {
    status.textContent = 'Could not reach setup. Reload this page and try again.';
    button.disabled = false;
  }
});
const screen = document.querySelector('img');
const status = document.querySelector('p');
let previous;
let running = true;
const authorization = () => base ? {'X-Setup-Session': token} : {Authorization: 'Bearer ' + token};
async function refresh() {
  try {
    const response = await fetch(base + '/frame', {headers: authorization()});
    if (response.status === 202) {
      status.textContent = previous ? 'Verifying your Amazon account…' : 'Starting Chrome and opening Amazon…';
      screen.hidden = true;
      screen.removeAttribute('src');
      setTimeout(refresh, 500);
      return;
    }
    if (response.status === 409 && base && response.headers.get('Content-Type')?.includes('application/json')) {
      const result = await response.json();
      status.textContent = result.message;
      screen.hidden = true;
      screen.removeAttribute('src');
      if (previous) URL.revokeObjectURL(previous);
      sessionStorage.removeItem(storageKey);
      running = false;
      return;
    }
    if (base && (response.status === 409 || response.status === 429)) {
      setTimeout(refresh, 500);
      return;
    }
    if (!response.ok) {
      if (base && response.status === 403) {
        sessionStorage.removeItem(storageKey);
        token = null;
        form.hidden = false;
        form.querySelector('button').disabled = false;
        status.textContent = 'The previous enrollment ended. Click Connect Amazon to start again.';
        return;
      }
      status.textContent = response.status === 409
        ? 'Setup is finishing. Check the host terminal for the result.'
        : 'This setup link is unavailable.';
      running = false;
      return;
    }
    const next = URL.createObjectURL(await response.blob());
    screen.src = next;
    screen.hidden = false;
    if (base && !previous) status.textContent = 'Click inside the remote browser to type or paste.';
    if (previous) URL.revokeObjectURL(previous);
    previous = next;
  } catch {
    status.textContent = 'The setup connection closed. Check the host terminal for the result.';
    running = false;
  }
  if (running) setTimeout(refresh, 250);
}
let pending = Promise.resolve();
function input(event) {
  if (!running) return;
  pending = pending.then(async () => {
    if (!running) return;
    const response = await fetch(base + '/input', {
      method: 'POST', headers: {...authorization(), 'Content-Type': 'application/json'},
      body: JSON.stringify(event),
    });
    if (!response.ok && response.status !== 409) status.textContent = 'Input failed. Try again.';
  }).catch(() => { status.textContent = 'The setup connection closed.'; });
}
screen.addEventListener('click', event => {
  const rect = screen.getBoundingClientRect();
  input({x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height});
  screen.focus();
});
screen.addEventListener('keydown', event => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  event.preventDefault();
  input({key: event.key, shift: event.shiftKey});
});
document.addEventListener('paste', event => {
  if (!token || !running || document.activeElement !== screen) return;
  const text = event.clipboardData?.getData('text/plain');
  if (!text) return;
  event.preventDefault();
  if (text.length > ${maxPasteLength}) {
    status.textContent = 'Paste up to ${maxPasteLength} characters at a time.';
    return;
  }
  input({text});
});
screen.addEventListener('wheel', event => {
  event.preventDefault();
  input({scroll: Math.max(-600, Math.min(600, event.deltaY))});
}, {passive: false});
if (token) refresh();
`;

const html = (base: string) => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Amazon account setup</title>
<style>body{font:16px system-ui;max-width:1200px;margin:24px auto;padding:0 16px}
img:not([hidden]){display:block;max-width:100%;border:1px solid #888}img:focus{outline:2px solid #1769aa}</style>
<h1>Amazon account setup</h1>
<form hidden><label>Account alias <input name="alias" required pattern="[a-z][a-z0-9\\-]{0,39}" value="personal"></label> <button>Connect Amazon</button></form>
<p aria-live="polite"></p>
<img hidden tabindex="0" alt="Remote sign-in browser"><script src="${base}/setup.js" defer></script></html>`;

const keys = new Set(['Tab', 'Enter', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight',
  'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

export function remoteSetupHeaders(res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
}

export function serveRemoteSetupPage(path: string, base: string, res: ServerResponse) {
  res.setHeader('Content-Type', path === '/setup.js' ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8');
  res.end(path === '/setup.js' ? script : html(base));
}

export const end = (res: ServerResponse, status: number) => { res.statusCode = status; res.end(); };

export function remoteBrowser(page: Page, origin: string, active: () => boolean) {
  let inputPending = false;
  let framePending = false;
  return async (path: string, req: IncomingMessage, res: ServerResponse) => {
    if (!active()) return end(res, 409);
    if (req.method === 'GET' && path === '/frame') {
      if (framePending) return end(res, 429);
      framePending = true;
      try {
        const frame = await page.screenshot({ type: 'jpeg', quality: 75, timeout: 3_000 });
        if (!active()) return end(res, 409);
        res.setHeader('Content-Type', 'image/jpeg');
        return res.end(frame);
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
      if (!active()) return end(res, 409);
      if (!event || typeof event !== 'object') return end(res, 400);
      if (typeof event.key === 'string' && keys.has(event.key)) {
        await page.keyboard.press(event.shift === true ? 'Shift+' + event.key : event.key);
      } else if (typeof event.key === 'string' && [...event.key].length === 1) {
        await page.keyboard.insertText(event.key);
      } else if (typeof event.text === 'string' && event.text.length > 0 && event.text.length <= maxPasteLength) {
        await page.keyboard.insertText(event.text);
      } else if (Number.isFinite(event.scroll) && Math.abs(event.scroll) <= 600) {
        await page.mouse.wheel(0, event.scroll);
      } else if (Number.isFinite(event.x) && Number.isFinite(event.y) &&
        event.x >= 0 && event.x < 1 && event.y >= 0 && event.y < 1) {
        const viewport = page.viewportSize();
        if (!viewport) return end(res, 409);
        await page.mouse.click(event.x * viewport.width, event.y * viewport.height);
      } else {
        return end(res, 400);
      }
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
