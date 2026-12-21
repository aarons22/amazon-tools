import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectUsProfile } from '../src/amazon/us-enrollment.ts';
import { account, listAccounts, profileDirectory, removeAccount, saveAccount, withAccountLock } from '../src/profile.ts';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setupHttp } from '../src/setup-http.ts';

test('setup requires independent Access authorization and an enrollment session', async () => {
  const controller = new AbortController();
  const enrollment = Promise.withResolvers<void>();
  let origin: string;
  let setup: ReturnType<typeof setupHttp>;
  const server = createServer((req, res) => void setup.handle(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert(address && typeof address !== 'string');
    origin = 'http://127.0.0.1:' + address.port;
    setup = setupHttp(origin, async assertion => {
      if (assertion === 'setup-assertion' || assertion === 'other-user-assertion') {
        return { issuer: 'test', subject: assertion, email: assertion + '@example.test' };
      }
      return undefined;
    }, controller.signal, user => '/profiles/' + user.subject,
      async (root, _signal, _show, viewport) => {
        assert.equal(root, '/profiles/setup-assertion');
        assert.deepEqual(viewport, { width: 350, height: 700, mobile: true });
        await enrollment.promise;
      });
    const access = { 'Cf-Access-Jwt-Assertion': 'setup-assertion' };
    const mcp = { 'Cf-Access-Jwt-Assertion': 'mcp-assertion' };
    assert.equal((await fetch(origin + '/setup', { headers: mcp })).status, 401);
    const page = await fetch(origin + '/setup', { headers: access });
    const html = await page.text();
    assert.match(html, /Connect Amazon/);
    assert.doesNotMatch(html, /name="nickname"/);
    assert.equal(page.headers.get('Cache-Control'), 'no-store');

    const start = (source: string, acknowledged = true) => fetch(origin + '/setup/start', {
      method: 'POST',
      headers: { ...access, Origin: source, 'Content-Type': 'application/json' },
      body: JSON.stringify({ acknowledged, width: 350, height: 700, mobile: true }),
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
    assert.equal((await frame({
      'Cf-Access-Jwt-Assertion': 'other-user-assertion', 'X-Setup-Session': token,
    })).status, 403);
    const enrolled = { ...access, 'X-Setup-Session': token };
    assert.equal((await frame(enrolled)).status, 202);

    enrollment.resolve();
    const result = await frame(enrolled);
    assert.equal(result.status, 409);
    assert.deepEqual(await result.json(), { message: 'Amazon account connected. You can close this tab and ask your MCP client to list your recent Amazon orders.' });
  } finally {
    enrollment.resolve();
    controller.abort();
    server.close();
    server.closeAllConnections();
  }
});


test('browser enrollment recognizes an existing identity and keeps its account handle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'amazon-browser-enrollment-'));
  const signal = new AbortController().signal;
  try {
    await withAccountLock(root, 'personal', () => saveAccount('personal', 'first-id', root, 'first@example.test'));
    await connectUsProfile('account-new-session', 'first-id', join(root, 'account-new-session'), signal, root);
    assert.deepEqual(await listAccounts(root), ['personal']);
    const existing = await account('personal', root);
    assert.equal(existing?.emailHint, 'first@example.test');
    assert.equal(profileDirectory(root, 'personal', existing), join(root, 'account-new-session'));

    await connectUsProfile('account-second', 'second-id', join(root, 'account-second'), signal, root);
    assert.deepEqual(await listAccounts(root), ['account-second', 'personal']);
    assert.equal((await account('account-second', root))?.identity, 'second-id');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('removal deletes only the chosen profile in the caller’s account directory', async () => {
  const base = await mkdtemp(join(tmpdir(), 'amazon-account-removal-'));
  try {
    const owner = join(base, 'owner');
    const other = join(base, 'other');
    for (const root of [owner, other]) {
      await withAccountLock(root, 'personal', async () => {
        await mkdir(join(root, 'current-session'));
        await saveAccount('personal', 'profile-id', root, undefined, 'current-session');
        await assert.rejects(removeAccount('personal', root), /profile_busy/);
      });
    }
    assert.equal(await removeAccount('personal', owner), true);
    assert.deepEqual(await listAccounts(owner), []);
    await assert.rejects(stat(join(owner, 'current-session')), { code: 'ENOENT' });
    assert.deepEqual(await listAccounts(other), ['personal']);
    assert((await stat(join(other, 'current-session'))).isDirectory());
    assert.equal(await removeAccount('personal', owner), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
