import { createHash, createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';

import { join } from 'node:path';

export type AccessIdentity = { issuer: string; subject: string; email: string };

export function accessProfileRoot(base: string, user: AccessIdentity, legacyOwnerEmail?: string) {
  if (legacyOwnerEmail && user.email.toLowerCase() === legacyOwnerEmail.toLowerCase()) return base;
  const key = createHash('sha256').update(JSON.stringify([user.issuer, user.subject])).digest('hex');
  return join(base, '.users', key);
}

type Jwks = { keys: (JsonWebKey & { kid?: string })[] };

// Verifies the Cloudflare Access JWT that Access adds to every request it lets through
// (Cf-Access-Jwt-Assertion), whether the client signed in with OAuth or a service token.
export function accessVerifier(options: {
  teamDomain: string;
  audience: string;
  fetchKeys?: () => Promise<Jwks>;
  now?: () => number;
}) {
  const issuer = 'https://' + options.teamDomain;
  const fetchKeys = options.fetchKeys ?? (async () => {
    const response = await fetch(issuer + '/cdn-cgi/access/certs', { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error('access_keys_unavailable');
    return await response.json() as Jwks;
  });
  const now = options.now ?? Date.now;
  let keys = new Map<string, KeyObject>();
  let fetchedAt = 0;

  async function key(kid: string) {
    if (!keys.has(kid) && now() - fetchedAt > 60_000) {
      fetchedAt = now();
      const jwks = await fetchKeys();
      keys = new Map(jwks.keys.filter((jwk) => jwk.kid && jwk.kty === 'RSA')
        .map((jwk) => [jwk.kid!, createPublicKey({ key: jwk, format: 'jwk' })]));
    }
    return keys.get(kid);
  }

  return async function verifyAccess(token: string | undefined): Promise<AccessIdentity | undefined> {
    try {
      const parts = token?.split('.');
      if (!parts || parts.length !== 3) return undefined;
      const [header, payload, signature] = parts;
      const head = JSON.parse(Buffer.from(header, 'base64url').toString());
      if (head.alg !== 'RS256' || typeof head.kid !== 'string') return undefined;
      const publicKey = await key(head.kid);
      if (!publicKey) return undefined;
      const signed = verify('RSA-SHA256', Buffer.from(header + '.' + payload), publicKey,
        Buffer.from(signature, 'base64url'));
      if (!signed) return undefined;
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      const seconds = now() / 1000;
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (claims.iss === issuer
        && audiences.includes(options.audience)
        && typeof claims.exp === 'number' && claims.exp > seconds
        && (claims.nbf === undefined || (typeof claims.nbf === 'number' && claims.nbf <= seconds + 60))
        && typeof claims.sub === 'string' && claims.sub.length > 0
        && typeof claims.email === 'string' && claims.email.length > 0) {
        return { issuer, subject: claims.sub, email: claims.email };
      }
      return undefined;
    } catch {
      return undefined;
    }
  };
}
