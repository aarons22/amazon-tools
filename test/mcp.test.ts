import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { account, enroll, readAs, saveAccount } from '../src/profile.ts';
import { fixture, oldOrder, recentOrder, privateMarker } from './fixture.ts';

const december = { from: '2026-12-01', to: '2026-12-31' };
const autumn = { from: '2026-09-01', to: '2026-12-31' };

test('stdio client reads synthetic orders and refund evidence with account-scoped pagination', { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'amazon-mcp-'));
  const requests: string[] = [];
  let fault: 'redirect' | 'unavailable' | 'expired' | undefined;
  const origin = fixture((path, response) => {
    if (fault === 'expired' && path === '/identity') {
      response.writeHead(401, { 'Content-Type': 'text/html' }).end('<main>Sign in required</main>');
      return true;
    }
    if (path !== '/orders/' + oldOrder || !fault) return false;
    if (fault === 'redirect') response.writeHead(302, { Location: '/cancel' }).end();
    else response.writeHead(503, { 'Content-Type': 'text/html' }).end('<main>Unavailable</main>');
    return true;
  });
  origin.prependListener('request', request => requests.push(request.method + ' ' + request.url));
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const address = origin.address();
  assert(address && typeof address !== 'string');
  const env = {
    AMAZON_FIXTURE_HOME: root,
    AMAZON_FIXTURE_ORIGIN: 'http://127.0.0.1:' + address.port,
  };
  Object.assign(process.env, env);
  const clients: Client[] = [];
  const diagnostics: string[] = [];
  const protocolResults: unknown[] = [];
  async function connect() {
    const client = new Client({ name: 'fixture-test', version: '0.1.0' });
    clients.push(client);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/server.ts', import.meta.url))],
      env, stderr: 'pipe',
    });
    transport.stderr?.on('data', chunk => diagnostics.push(String(chunk)));
    await client.connect(transport);
    return client;
  }

  try {
    let client = await connect();
    const empty = await client.callTool({ name: 'list_accounts', arguments: {} });
    const result = empty.structuredContent as Record<string, unknown>;
    assert.deepEqual(result.accounts, []);
    assert.match(String(result.message), /npm run setup -- <alias>/);

    const signal = AbortSignal.timeout(25_000);
    for (const alias of ['one', 'two']) {
      await enroll(alias, signal, {
        headless: true, onLoginReady: async page => page.getByRole('button', { name: 'Account ' + alias }).click(),
      });
    }
    const firstAccount = await account('one', root);
    assert(firstAccount);
    await saveAccount('one', firstAccount.identity, root, 'first@example.test');
    const call = async (name: string, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      protocolResults.push(result);
      return result;
    };
    const positive = async (name: string, args = {}) => {
      const result = await call(name, args);
      assert(!result.isError, JSON.stringify(result));
      assert(result.structuredContent);
      return result.structuredContent as Record<string, unknown>;
    };

    assert.match(client.getInstructions() ?? '', /npm run setup -- <alias>/);
    assert.match(client.getInstructions() ?? '', /ask which account to use/);
    assert.doesNotMatch(client.getInstructions() ?? '', /AMAZON_MCP_ACCOUNTS/);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(),
      ['find_refunds', 'get_order', 'list_accounts', 'list_orders']);
    assert.deepEqual((await positive('list_accounts')).accounts, [
      { alias: 'one', marketplace: 'synthetic-us', displayName: 'first@example.test' }, { alias: 'two', marketplace: 'synthetic-us' },
    ]);

    const first = await positive('list_orders', { account: 'one', purchaseWindow: autumn });
    assert.equal((first.orders as { orderId: string }[])[0].orderId, recentOrder);
    const checkpoint = requests.length;
    const wrongAccount = await call('list_orders', { account: 'two', purchaseWindow: autumn, cursor: first.nextCursor });
    assert.equal(wrongAccount.isError, true);
    const invalidOrder = await call('get_order', { account: 'one', orderId: 'https://example.org' });
    assert.equal(invalidOrder.isError, true);
    assert.equal(requests.length, checkpoint);
    const second = await positive('list_orders', { account: 'one', purchaseWindow: autumn, cursor: first.nextCursor });
    assert.equal((second.orders as { orderId: string }[])[0].orderId, oldOrder);

    const recent = await positive('find_refunds', { account: 'one', refundWindow: december });
    assert.deepEqual(recent.refunds, []);
    assert.deepEqual(recent.coverage && (recent.coverage as Record<string, unknown>).completeRefundDateCoverage, false);
    const broader = await positive('find_refunds', { account: 'one', refundWindow: december, purchaseWindow: autumn });
    const matched = await positive('find_refunds', {
      account: 'one', refundWindow: december, purchaseWindow: autumn, cursor: broader.nextCursor,
    });
    assert.deepEqual(matched.refunds, [{
      refundId: 'f1', orderId: oldOrder, itemIds: ['a', 'b'], status: 'issued',
      issueDate: '2026-12-03', amountMinor: 2200, currency: 'USD',
    }]);

    await client.close();
    client = await connect();
    const order = await positive('get_order', { account: 'one', orderId: oldOrder });
    assert.equal(order.amountMinor, 2200);
    assert.deepEqual(order.returns, [{ returnId: 'r1', status: 'received', itemIds: ['a', 'b'] }]);
    assert.equal((await call('get_order', { account: 'two', orderId: oldOrder })).isError, true);
    await readAs('one', AbortSignal.timeout(10_000), async () => {
      const busy = await call('get_order', { account: 'one', orderId: oldOrder });
      assert.equal(busy.isError, true);
      assert.match(JSON.stringify(busy), /profile_busy/);
    });
    fault = 'redirect';
    const rejected = await call('get_order', { account: 'one', orderId: oldOrder });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected), /redirect_blocked/);
    fault = 'unavailable';
    const partial = await positive('find_refunds', { account: 'one', refundWindow: december, purchaseWindow: autumn });
    const failedDetail = await positive('find_refunds', {
      account: 'one', refundWindow: december, purchaseWindow: autumn, cursor: partial.nextCursor,
    });
    assert.deepEqual((failedDetail.coverage as Record<string, unknown>).unavailableOrders, [oldOrder]);
    assert(failedDetail.retryCursor);
    fault = 'expired';
    const expired = await call('get_order', { account: 'one', orderId: oldOrder });
    assert.equal(expired.isError, true);
    assert.match(JSON.stringify(expired), /sign_in_required/);
    assert.match(JSON.stringify(expired), /same alias/);
    assert(!JSON.stringify(protocolResults).includes(privateMarker));
    assert(!diagnostics.join('').includes(privateMarker));
    assert(!requests.some(request => /\/(cancel|return\/start)/.test(request)));
  } finally {
    await Promise.all(clients.map(client => client.close()));
    origin.close();
    await rm(root, { recursive: true, force: true });
  }
});
