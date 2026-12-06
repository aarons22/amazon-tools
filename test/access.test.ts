import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { accessVerifier } from '../src/access.ts';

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

const valid = { iss: 'https://' + teamDomain, aud: [audience], exp: now / 1000 + 300, nbf: now / 1000 - 5 };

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
  assert.equal(await verifyAccess(jwt(valid)), true);
  assert.equal(await verifyAccess(jwt(valid)), true);
  assert.equal(fetches, 1);
  assert.equal(await verifyAccess(undefined), false);
  assert.equal(await verifyAccess('not.a.jwt'), false);
  assert.equal(await verifyAccess(jwt(valid, other)), false);
  assert.equal(await verifyAccess(jwt({ ...valid, aud: ['b'.repeat(64)] })), false);
  assert.equal(await verifyAccess(jwt({ ...valid, iss: 'https://evil.cloudflareaccess.com' })), false);
  assert.equal(await verifyAccess(jwt({ ...valid, exp: now / 1000 - 1 })), false);
  assert.equal(await verifyAccess(jwt(valid, privateKey, 'unknown')), false);
  assert.equal(fetches, 1, 'unknown key ids do not refetch keys within a minute');
});
