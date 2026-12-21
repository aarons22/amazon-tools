import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { accessProfileRoot, accessVerifier } from '../src/access.ts';

const audience = 'a'.repeat(64);
const teamDomain = 'team.cloudflareaccess.com';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const now = 1_800_000_000_000;

function jwt(claims: object, key = privateKey, kid = 'k1') {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = encode({ alg: 'RS256', kid }) + '.' + encode(claims);
  return body + '.' + sign('RSA-SHA256', Buffer.from(body), key).toString('base64url');
}

const valid = { sub: 'test-person', email: 'person@example.test', iss: 'https://' + teamDomain, aud: [audience], exp: now / 1000 + 300, nbf: now / 1000 - 5 };

test('accepts only Access JWTs signed for this application', async () => {
  let fetches = 0;
  const verifyAccess = accessVerifier({
    teamDomain,
    audience,
    now: () => now,
    fetchKeys: async () => {
      fetches++;
      return { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] };
    },
  });
  assert.deepEqual(await verifyAccess(jwt(valid)), { issuer: valid.iss, subject: valid.sub, email: valid.email });
  assert.deepEqual(await verifyAccess(jwt(valid)), { issuer: valid.iss, subject: valid.sub, email: valid.email });
  assert.equal(fetches, 1);
  assert.equal(await verifyAccess(undefined), undefined);
  assert.equal(await verifyAccess('not.a.jwt'), undefined);
  assert.equal(await verifyAccess(jwt(valid, other)), undefined);
  assert.equal(await verifyAccess(jwt({ ...valid, aud: ['b'.repeat(64)] })), undefined);
  assert.equal(await verifyAccess(jwt({ ...valid, iss: 'https://evil.cloudflareaccess.com' })), undefined);
  assert.equal(await verifyAccess(jwt({ ...valid, exp: now / 1000 - 1 })), undefined);
  assert.equal(await verifyAccess(jwt(valid, privateKey, 'unknown')), undefined);
  assert.equal(await verifyAccess(jwt({ ...valid, sub: '', email: undefined })), undefined);
  assert.equal(fetches, 1, 'unknown key ids do not refetch keys within a minute');
});


test('profile roots are isolated by Access subject and the legacy root requires the configured owner', () => {
  const first = { issuer: valid.iss, subject: valid.sub, email: valid.email };
  const second = { ...first, subject: 'another-person', email: 'other@example.test' };
  assert.notEqual(accessProfileRoot('/profiles', first), accessProfileRoot('/profiles', second));
  assert.equal(accessProfileRoot('/profiles', first, first.email), '/profiles');
  assert.notEqual(accessProfileRoot('/profiles', second, first.email), '/profiles');
  assert.notEqual(accessProfileRoot('/profiles', first), '/profiles');
});
