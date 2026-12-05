import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { Page } from 'playwright';
import { test } from 'node:test';
import { enroll, listAccounts, readAs, visit, withProfile } from '../src/profile.ts';
import { fixture } from './fixture.ts';

test('persistent profiles isolate accounts and reject overlapping profile access', { timeout: 45_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'amazon-profile-'));
  const origin = fixture().listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const address = origin.address();
  assert(address && typeof address !== 'string');
  process.env.AMAZON_FIXTURE_HOME = root;
  process.env.AMAZON_FIXTURE_ORIGIN = 'http://127.0.0.1:' + address.port;
  const signal = AbortSignal.timeout(35_000);
  try {
    const loginReady = Promise.withResolvers<Page>();
    const firstEnrollment = enroll('first', signal, {
      headless: true, onLoginReady: async page => loginReady.resolve(page),
    });
    const firstPage = await Promise.race([
      loginReady.promise,
      firstEnrollment.then(() => { throw new Error('Setup finished before sign-in'); }),
    ]);
    assert.deepEqual(await listAccounts(), []);
    await firstPage.getByRole('button', { name: 'Account one' }).click();
    await firstEnrollment;
    await enroll('first', AbortSignal.timeout(10_000), {
      headless: true, onLoginReady: async () => assert.fail('Existing session prompted for sign-in'),
    });
    await enroll('second', signal, {
      headless: true, onLoginReady: async page => page.getByRole('button', { name: 'Account two' }).click(),
    });
    assert.deepEqual(await listAccounts(), ['first', 'second']);
    await readAs('first', signal, async page => {
      await visit(page, '/orders');
      assert.equal(await page.locator('article').count(), 1);
      await assert.rejects(withProfile('first', false, signal, async () => {}), /profile_busy/);
    });
    await withProfile('first', true, signal, async page => {
      await visit(page, '/login');
      await page.getByRole('button', { name: 'Account two' }).click();
    }, true);
    await assert.rejects(enroll('first', signal, { headless: true }), /account_mismatch/);
    await assert.rejects(readAs('first', signal, async () => {}), /account_mismatch/);
    await withProfile('second', true, signal, async page => page.context().clearCookies(), true);
    await assert.rejects(readAs('second', signal, async () => {}), /sign_in_required/);
    await enroll('second', signal, {
      headless: true, onLoginReady: async page => page.getByRole('button', { name: 'Account two' }).click(),
    });
    await readAs('second', signal, async page => visit(page, '/orders'));
    await assert.rejects(enroll('cancelled', signal, {
      headless: true, onLoginReady: async page => page.close(),
    }), /setup_cancelled/);
    assert.deepEqual(await listAccounts(), ['first', 'second']);
  } finally {
    origin.close();
    await rm(root, { recursive: true, force: true });
  }
});
