import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setupHttp } from '../src/setup-http.ts';

test('setup requires independent Access authorization and an enrollment session', async () => {
  const controller = new AbortController();
  const enrollment = Promise.withResolvers<void>();
  let origin: string;
  let setup: ReturnType<typeof setupHttp>;
  const server = createServer((req, res) => void setup(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert(address && typeof address !== 'string');
    origin = 'http://127.0.0.1:' + address.port;
    setup = setupHttp(origin, async assertion => assertion === 'setup-assertion', controller.signal,
      async alias => {
        assert.equal(alias, 'personal');
        await enrollment.promise;
      });
    const access = { 'Cf-Access-Jwt-Assertion': 'setup-assertion' };
    const mcp = { 'Cf-Access-Jwt-Assertion': 'mcp-assertion' };
    assert.equal((await fetch(origin + '/setup', { headers: mcp })).status, 401);
    const page = await fetch(origin + '/setup', { headers: access });
    assert.match(await page.text(), /Connect Amazon/);
    assert.equal(page.headers.get('Cache-Control'), 'no-store');

    const start = (source: string, acknowledged = true) => fetch(origin + '/setup/start', {
      method: 'POST',
      headers: { ...access, Origin: source, 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias: 'personal', acknowledged }),
    });
    assert.equal((await start('https://other.example')).status, 403);
    assert.equal((await start(origin, false)).status, 400);
    const response = await start(origin);
    assert.equal(response.status, 200);
    const { token } = await response.json();
    assert.equal((await start(origin)).status, 409);
    const frame = (headers: Record<string, string>) => fetch(origin + '/setup/frame', { headers });
    assert.equal((await frame(access)).status, 403);
    assert.equal((await frame({ ...mcp, 'X-Setup-Session': token })).status, 401);
    const enrolled = { ...access, 'X-Setup-Session': token };
    assert.equal((await frame(enrolled)).status, 202);

    enrollment.resolve();
    const result = await frame(enrolled);
    assert.equal(result.status, 409);
    assert.deepEqual(await result.json(), { message: 'Amazon account connected. You can close this tab and ask your MCP client to list recent Amazon orders for personal.' });
  } finally {
    enrollment.resolve();
    controller.abort();
    server.close();
    server.closeAllConnections();
  }
});
