import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { account, enroll, readAs, saveAccount } from '../src/profile.ts';
import { fixture, oldOrder, recentOrder, privateMarker } from './fixture.ts';

const december = { from: '2026-12-01', to: '2026-12-31' };
const autumn = { from: '2026-09-01', to: '2026-12-31' };

test('MCP client reads synthetic orders and refund evidence with account-scoped pagination', { timeout: 90_000 }, async () => {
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
  Object.assign(process.env, {
    AMAZON_MCP_MODE: 'fixture',
    AMAZON_FIXTURE_HOME: root,
    AMAZON_FIXTURE_ORIGIN: 'http://127.0.0.1:' + address.port,
  });
  const { createServer } = await import('../src/mcp.ts');
  const lifetime = new AbortController();
  const clients: Client[] = [];
  const servers: McpServer[] = [];
  const diagnostics: string[] = [];
  const writeStderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
    diagnostics.push(String(chunk));
    return writeStderr(chunk, ...rest);
  }) as typeof process.stderr.write;
  const protocolResults: unknown[] = [];
  async function connect() {
    const client = new Client({ name: 'fixture-test', version: '0.1.0' });
    const server = createServer(lifetime.signal);
    clients.push(client);
    servers.push(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }

  try {
    let client = await connect();
    const empty = await client.callTool({ name: 'list_accounts', arguments: {} });
    const result = empty.structuredContent as Record<string, unknown>;
    assert.deepEqual(result.accounts, []);
    assert.equal(result.message, 'No accounts are enrolled.');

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

    assert.match(client.getInstructions() ?? '', /setup page/);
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
    assert.match(JSON.stringify(expired), /setup page/);
    assert(!JSON.stringify(protocolResults).includes(privateMarker));
    assert(!diagnostics.join('').includes(privateMarker));
    assert(!requests.some(request => /\/(cancel|return\/start)/.test(request)));
  } finally {
    process.stderr.write = writeStderr;
    lifetime.abort();
    await Promise.all(clients.map(client => client.close()));
    await Promise.all(servers.map(server => server.close()));
    origin.close();
    await rm(root, { recursive: true, force: true });
  }
});
