import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Page } from 'playwright';

const script = String.raw`
const token = location.hash.slice(1);
history.replaceState(null, '', '/');
const headers = {Authorization: 'Bearer ' + token};
const screen = document.querySelector('img');
const status = document.querySelector('p');
let previous;
let running = true;
async function refresh() {
  try {
    const response = await fetch('/frame', {headers});
    if (!response.ok) {
      status.textContent = response.status === 409
        ? 'Setup is finishing. Check the host terminal for the result.'
        : 'This setup link is unavailable.';
      running = false;
      return;
    }
    const next = URL.createObjectURL(await response.blob());
    screen.src = next;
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
    const response = await fetch('/input', {
      method: 'POST', headers: {...headers, 'Content-Type': 'application/json'},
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
screen.addEventListener('wheel', event => {
  event.preventDefault();
  input({scroll: Math.max(-600, Math.min(600, event.deltaY))});
}, {passive: false});
refresh();
`;

const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Amazon account setup</title>
<style>body{font:16px system-ui;max-width:1200px;margin:24px auto;padding:0 16px}
img{display:block;max-width:100%;border:1px solid #888}img:focus{outline:2px solid #1769aa}</style>
<h1>Amazon account setup</h1>
<p>Click inside the remote browser to sign in and enter your verification code.</p>
<img tabindex="0" alt="Remote sign-in browser"><script src="/setup.js" defer></script></html>`;

const keys = new Set(['Tab', 'Enter', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight',
  'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

export async function withRemoteSetup<T>(
  page: Page, verify: () => Promise<T>, port: number, showLink = (url: string) => console.error(url),
) {
  const token = randomBytes(32).toString('base64url');
  let origin = '';
  let active = true;
  let inputPending = false;
  let framePending = false;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    const end = (status: number) => { res.statusCode = status; res.end(); };
    void (async () => {
      if (req.headers.host !== new URL(origin).host) return end(403);
      if (req.method === 'GET' && (req.url === '/' || req.url === '/setup.js')) {
        res.setHeader('Content-Type', req.url === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8');
        return res.end(req.url === '/' ? html : script);
      }
      if (req.headers.authorization !== 'Bearer ' + token) return end(403);
      if (!active) return end(409);
      if (req.method === 'GET' && req.url === '/frame') {
        if (framePending) return end(429);
        framePending = true;
        try {
          const frame = await page.screenshot({ type: 'jpeg', quality: 75, timeout: 3_000 });
          if (!active) return end(409);
          res.setHeader('Content-Type', 'image/jpeg');
          return res.end(frame);
        } finally {
          framePending = false;
        }
      }
      if (req.method !== 'POST' || req.url !== '/input') return end(404);
      if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') return end(403);
      if (inputPending) return end(429);
      inputPending = true;
      try {
        let body = '';
        for await (const chunk of req) {
          body += chunk.toString();
          if (body.length > 512) return end(413);
        }
        const event = JSON.parse(body);
        if (!active) return end(409);
        if (!event || typeof event !== 'object') return end(400);
        if (typeof event.key === 'string' && keys.has(event.key)) {
          await page.keyboard.press(event.shift === true ? 'Shift+' + event.key : event.key);
        } else if (typeof event.key === 'string' && [...event.key].length === 1) {
          await page.keyboard.insertText(event.key);
        } else if (Number.isFinite(event.scroll) && Math.abs(event.scroll) <= 600) {
          await page.mouse.wheel(0, event.scroll);
        } else if (Number.isFinite(event.x) && Number.isFinite(event.y) &&
          event.x >= 0 && event.x < 1 && event.y >= 0 && event.y < 1) {
          const viewport = page.viewportSize();
          if (!viewport) return end(409);
          await page.mouse.click(event.x * viewport.width, event.y * viewport.height);
        } else {
          return end(400);
        }
        return end(204);
      } finally {
        inputPending = false;
      }
    })().catch(() => end(active ? 400 : 409));
  });

  server.listen(port, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('setup_listener_failed');
    origin = 'http://127.0.0.1:' + address.port;
    showLink(origin + '/#' + token);
    return await verify();
  } finally {
    active = false;
    server.close();
    server.closeAllConnections();
  }
}
