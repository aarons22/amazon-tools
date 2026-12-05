import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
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
  const { signal } = new AbortController();
  try {
    await enroll('first', async page => page.getByRole('button', { name: 'Account one' }).click(), signal, true);
    await enroll('second', async page => page.getByRole('button', { name: 'Account two' }).click(), signal, true);
    assert.deepEqual(await listAccounts(), ['first', 'second']);
    await readAs('first', signal, async page => {
      await visit(page, '/orders');
      assert.equal(await page.locator('article').count(), 1);
      await assert.rejects(withProfile('first', false, signal, async () => {}), /profile_busy/);
    });
    await assert.rejects(
      enroll('first', async page => page.getByRole('button', { name: 'Account two' }).click(), signal, true),
      /account_mismatch/,
    );
    await assert.rejects(readAs('first', signal, async () => {}), /account_mismatch/);
    await readAs('second', signal, async page => visit(page, '/orders'));
  } finally {
    origin.close();
    await rm(root, { recursive: true, force: true });
  }
});
