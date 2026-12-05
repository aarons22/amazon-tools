import { createServer, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

export const oldOrder = '111-1111111-1111111';
export const recentOrder = '222-2222222-2222222';
export const otherOrder = '333-3333333-3333333';
export const privateMarker = 'fixture-private-identity';

export function fixture(intercept?: (path: string, response: ServerResponse) => boolean) {
  return createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.invalid');
    const account = /\bfixture=(one|two)\b/.exec(request.headers.cookie ?? '')?.[1];
    const send = (status: number, html: string) => {
      response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(html);
    };
    if (request.headers['user-agent'] !== 'Agent/AmazonAccountMCP') return send(403, 'Agent identification required');
    if (intercept?.(url.pathname, response)) return;
    if (url.pathname === '/login') {
      if (request.method === 'POST') {
        let body = '';
        for await (const chunk of request) body += chunk;
        const selection = new URLSearchParams(body).get('account');
        if (selection !== 'one' && selection !== 'two') return send(400, 'Invalid account');
        response.setHeader('Set-Cookie', 'fixture=' + selection + '; Max-Age=86400; HttpOnly; SameSite=Strict; Path=/');
        return send(200, '<main data-sign-in="complete">Signed in. Verifying account.</main>');
      }
      return send(200, '<main><form method="post"><button name="account" value="one">Account one</button><button name="account" value="two">Account two</button></form></main>');
    }
    if (!account) return send(401, 'Sign in required');
    if (url.pathname === '/identity') return send(200, '<main data-account-id="' + privateMarker + '-' + account + '">Hello, Shopper</main>');

    const orders = account === 'one' ? [
      { id: recentOrder, date: '2026-12-01', amount: 4000 },
      { id: oldOrder, date: '2026-09-01', amount: 2200 },
    ] : [{ id: otherOrder, date: '2026-11-01', amount: 800 }];
    if (url.pathname === '/orders') {
      const after = url.searchParams.get('from') ?? '';
      const before = url.searchParams.get('to') ?? '9999';
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const matching = orders.filter(order => order.date >= after && order.date <= before);
      const visible = matching.slice(offset, offset + 1);
      const body = visible.map(order =>
        '<article data-order="' + order.id + '" data-date="' + order.date + '" data-amount="' + order.amount + '"></article>',
      ).join('');
      return send(200, '<main data-page="orders" data-more="' + (offset + 1 < matching.length) + '">' +
        (body || '<p data-empty>No orders</p>') + '</main>');
    }
    const order = orders.find(entry => url.pathname === '/orders/' + entry.id);
    if (!order) return send(404, 'Order unavailable');
    const items = '<li data-item="a" data-title="Glass jar" data-quantity="1"></li>' +
      '<li data-item="b" data-title="Lid" data-quantity="1"></li>';
    const events = order.id === oldOrder
      ? '<p data-return="r1" data-status="received" data-items="a,b"></p>' +
        '<p data-refund="f1" data-status="issued" data-date="2026-12-03" data-amount="2200" data-items="a,b"></p>'
      : order.id === recentOrder
        ? '<p data-return="r2" data-status="in_transit" data-items="a"></p>'
        : '';
    return send(200, '<main data-page="order" data-order="' + order.id + '" data-date="' + order.date +
      '" data-amount="' + order.amount + '"><ul>' + items + '</ul>' + events +
      '<a href="/cancel">Cancel order</a><a href="/return/start">Start a return</a></main>');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  fixture().listen(4317, '127.0.0.1', () => console.error('Synthetic pages at http://127.0.0.1:4317'));
}
