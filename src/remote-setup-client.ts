export const remoteKeys = new Set(['Tab', 'Enter', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight',
  'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

export const maxPasteLength = 1024;
export const setupScript = String.raw`
const base = location.pathname === '/setup' ? '/setup' : '';
const storageKey = 'amazon-setup-session';
let token = base ? sessionStorage.getItem(storageKey) : location.hash.slice(1);
history.replaceState(null, '', base || '/');
const form = document.querySelector('form');
const connect = form.querySelector('button');
const acknowledgment = form.elements.acknowledged;
let submitting = false;
function syncConnectButton() {
  connect.disabled = submitting || !acknowledgment.checked;
}
acknowledgment.addEventListener('change', syncConnectButton);
window.addEventListener('pageshow', syncConnectButton);
syncConnectButton();
const signIn = document.querySelector('#sign-in');
const status = document.querySelector('#setup-status');
const keyboard = document.querySelector('#remote-keyboard');
const keyboardButton = document.querySelector('#open-keyboard');
const touch = navigator.maxTouchPoints > 0 && matchMedia('(pointer: coarse)').matches;
form.hidden = !base || Boolean(token);
signIn.hidden = !token;
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submitting || !acknowledgment.checked) return;
  submitting = true;
  syncConnectButton();
  try {
    const main = document.querySelector('main');
    const padding = parseFloat(getComputedStyle(main).paddingInlineStart);
    const response = await fetch(base + '/start', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        acknowledged: acknowledgment.checked,
        width: Math.round(main.clientWidth - 2 * padding),
        height: Math.round(window.innerHeight * .82),
        mobile: touch,
      }),
      redirect: 'manual',
    });
    if (!response.ok) {
      const messages = {
        400: 'Confirm you understand the session risk.',
        401: 'Your setup authorization expired. Reload this page to sign in again.',
        403: 'The setup request was rejected (403). Reload the setup page and try again.',
        409: 'An enrollment is already running. Return to its tab or try again in about three minutes.',
      };
      status.textContent = response.type === 'opaqueredirect'
        ? 'Cloudflare Access requires sign-in. Reload this page and try again.'
        : messages[response.status] || 'Could not start setup (HTTP ' + response.status + ').';
      return;
    }
    token = (await response.json()).token;
    sessionStorage.setItem(storageKey, token);
    form.hidden = true;
    signIn.hidden = false;
    status.textContent = 'Click inside the remote browser to sign in.';
    refresh();
  } catch {
    status.textContent = 'Could not reach setup. Reload this page and try again.';
  } finally {
    submitting = false;
    syncConnectButton();
  }
});
const screen = document.createElement('img');
screen.hidden = true;
screen.tabIndex = 0;
screen.alt = 'Remote Amazon browser';
signIn.append(screen);
let previous;
let running = true;
let frameFailures = 0;
const authorization = () => base ? {'X-Setup-Session': token} : {Authorization: 'Bearer ' + token};
async function refresh() {
  try {
    const response = await fetch(base + '/frame', {headers: authorization(), redirect: 'manual'});
    if (response.status === 202) {
      status.textContent = previous ? 'Verifying your Amazon account…' : 'Starting Chrome and opening Amazon…';
      screen.hidden = true;
      screen.removeAttribute('src');
      setTimeout(refresh, 500);
      return;
    }
    if (response.status === 409 && base && response.headers.get('Content-Type')?.includes('application/json')) {
      const result = await response.json();
      signIn.hidden = true;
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
    if (base && response.status >= 500 && ++frameFailures <= 5) {
      status.textContent = 'Waiting for the remote browser to respond…';
      setTimeout(refresh, 750);
      return;
    }
    if (!response.ok) {
      if (base && response.status === 403) {
        sessionStorage.removeItem(storageKey);
        token = null;
        signIn.hidden = true;
        form.hidden = false;
        syncConnectButton();
        status.textContent = 'The previous enrollment ended. Click Connect Amazon to start again.';
        return;
      }
      status.textContent = response.type === 'opaqueredirect' || response.status === 401
        ? 'Cloudflare Access needs you to sign in again. Reload this page.'
        : response.status === 409
          ? 'Setup is finishing. Check the host terminal for the result.'
          : 'The remote browser could not display a frame (HTTP ' + response.status + '). Reload this page to retry.';
      running = false;
      return;
    }
    if (!response.headers.get('Content-Type')?.startsWith('image/jpeg')) {
      status.textContent = 'The browser stream returned an unexpected response. Reload this page to retry.';
      running = false;
      return;
    }
    frameFailures = 0;
    const next = URL.createObjectURL(await response.blob());
    screen.src = next;
    screen.hidden = false;
    if (!previous) keyboardButton.hidden = !touch;
    if (!previous) status.textContent = touch
      ? 'Tap a field in Amazon, then tap Open keyboard to enter text.'
      : 'Click inside the remote browser to type or paste.';
    if (previous) URL.revokeObjectURL(previous);
    previous = next;
  } catch {
    status.textContent = 'The setup connection closed. Check the host terminal for the result.';
    running = false;
  }
  if (running) setTimeout(refresh, 250);
}
let pending = Promise.resolve();
let inputFailed = false;
function input(event) {
  if (!running) return;
  pending = pending.then(async () => {
    if (!running) return;
    const response = await fetch(base + '/input', {
      method: 'POST', headers: {...authorization(), 'Content-Type': 'application/json'},
      body: JSON.stringify(event), redirect: 'manual',
    });
    if (response.ok) {
      if (inputFailed) status.textContent = '';
      inputFailed = false;
    } else if (response.status !== 409) {
      inputFailed = true;
      status.textContent = response.type === 'opaqueredirect' || response.status === 401
        ? 'Cloudflare Access needs you to sign in again. Reload this page.'
        : 'Input failed. Try again.';
    }
  }).catch(() => {
    inputFailed = true;
    status.textContent = 'Input could not reach the remote browser. Try again.';
  });
}
screen.addEventListener('click', event => {
  const rect = screen.getBoundingClientRect();
  input({x: (event.clientX - rect.left - screen.clientLeft) / screen.clientWidth,
    y: (event.clientY - rect.top - screen.clientTop) / screen.clientHeight});
  if (!touch) screen.focus();
});
keyboardButton.addEventListener('click', () => {
  keyboard.focus({preventScroll: true});
});
keyboard.addEventListener('beforeinput', event => {
  if (event.inputType === 'insertCompositionText') return;
  if (event.inputType === 'deleteContentBackward') {
    event.preventDefault();
    input({key: 'Backspace'});
  } else if (event.inputType === 'insertLineBreak') {
    event.preventDefault();
    input({key: 'Enter'});
  }
});
keyboard.addEventListener('input', event => {
  if (event.isComposing) return;
  if (keyboard.value) input({text: keyboard.value.slice(0, ${maxPasteLength})});
  keyboard.value = '';
});
let touchStart;
screen.addEventListener('touchstart', event => {
  if (event.touches.length === 1) touchStart = event.touches[0].clientY;
}, {passive: true});
screen.addEventListener('touchend', event => {
  if (touchStart === undefined) return;
  const distance = touchStart - event.changedTouches[0].clientY;
  touchStart = undefined;
  if (Math.abs(distance) < 12) return;
  event.preventDefault();
  input({scroll: Math.max(-600, Math.min(600, distance * 1.5))});
}, {passive: false});
screen.addEventListener('touchcancel', () => { touchStart = undefined; });
const supportedKeys = new Set(${JSON.stringify([...remoteKeys])});
screen.addEventListener('keydown', event => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
  if (!supportedKeys.has(event.key) && [...event.key].length !== 1) return;
  event.preventDefault();
  input({key: event.key, shift: event.shiftKey});
});
document.addEventListener('paste', event => {
  if (!token || !running || document.activeElement !== screen && document.activeElement !== keyboard) return;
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
