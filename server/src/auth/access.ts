// Cloudflare Access JWT validation — docs-shepherd/01-Architecture/Security.md.
// Access sits in front of the dashboard; the Worker independently verifies the
// Cf-Access-Jwt-Assertion header (RS256 against the team's public JWKS) so a
// missing/misconfigured Access app fails closed.

const CERTS_TTL_MS = 60 * 60 * 1000;
const CLOCK_LEEWAY_S = 60;

interface AccessClaims {
  aud: string | string[];
  iss: string;
  exp: number;
  nbf?: number;
  email?: string;
  sub?: string;
}

// Module-level JWKS cache: config-derived, not request state — safe to share
// across requests within an isolate.
let jwksCache: { teamDomain: string; fetchedAt: number; keys: Map<string, CryptoKey> } | null = null;

async function getVerificationKey(teamDomain: string, kid: string): Promise<CryptoKey | null> {
  const stale =
    !jwksCache ||
    jwksCache.teamDomain !== teamDomain ||
    Date.now() - jwksCache.fetchedAt > CERTS_TTL_MS ||
    !jwksCache.keys.has(kid);
  if (stale) {
    const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
    if (!res.ok) {
      console.error(JSON.stringify({ event: "access_certs_fetch_failed", status: res.status }));
      return null;
    }
    const jwks = (await res.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
    const keys = new Map<string, CryptoKey>();
    for (const jwk of jwks.keys ?? []) {
      if (jwk.kty !== "RSA" || !jwk.kid) continue;
      try {
        keys.set(
          jwk.kid,
          await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]),
        );
      } catch {
        // skip malformed keys
      }
    }
    jwksCache = { teamDomain, fetchedAt: Date.now(), keys };
  }
  return jwksCache?.keys.get(kid) ?? null;
}

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "="));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function decodeJson<T>(b64url: string): T | null {
  try {
    return JSON.parse(new TextDecoder().decode(b64urlToBytes(b64url))) as T;
  } catch {
    return null;
  }
}

/** Returns the verified claims, or null when the token is invalid. */
export async function verifyAccessJwt(token: string, teamDomain: string, aud: string): Promise<AccessClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const header = decodeJson<{ alg?: string; kid?: string }>(parts[0]);
  const claims = decodeJson<AccessClaims>(parts[1]);
  if (!header || !claims || header.alg !== "RS256" || !header.kid) return null;

  const now = Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (
    claims.iss !== `https://${teamDomain}` ||
    !audiences.includes(aud) ||
    typeof claims.exp !== "number" ||
    claims.exp < now - CLOCK_LEEWAY_S ||
    (typeof claims.nbf === "number" && claims.nbf > now + CLOCK_LEEWAY_S)
  ) {
    return null;
  }

  const key = await getVerificationKey(teamDomain, header.kid);
  if (!key) return null;

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  return valid ? claims : null;
}
