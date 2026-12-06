import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';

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

  return async function verifyAccess(token: string | undefined): Promise<boolean> {
    try {
      const parts = token?.split('.');
      if (!parts || parts.length !== 3) return false;
      const [header, payload, signature] = parts;
      const head = JSON.parse(Buffer.from(header, 'base64url').toString());
      if (head.alg !== 'RS256' || typeof head.kid !== 'string') return false;
      const publicKey = await key(head.kid);
      if (!publicKey) return false;
      const signed = verify('RSA-SHA256', Buffer.from(header + '.' + payload), publicKey,
        Buffer.from(signature, 'base64url'));
      if (!signed) return false;
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      const seconds = now() / 1000;
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      return claims.iss === issuer
        && audiences.includes(options.audience)
        && typeof claims.exp === 'number' && claims.exp > seconds
        && (claims.nbf === undefined || claims.nbf <= seconds + 60);
    } catch {
      return false;
    }
  };
}
