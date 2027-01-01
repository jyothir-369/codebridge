import { createHash } from 'node:crypto';

/**
 * CodeBridge signing-key contract
 * ================================
 *
 * Roles
 * -----
 * 1. DEVICE AUTHENTICATION (`DEVICE_KEY_HASH`, `DEVICE_KEY`, `DEV_DEVICE_KEY`)
 *    Proves the *extension* (a VS Code window) may open a relay connection.
 *    The relay stores only `sha256(deviceKey)`; the plaintext key is shared via
 *    pairing (`pairing.json` -> VS Code SecretStorage `codebridge.deviceKey`).
 *    This key is NOT used to sign authorization envelopes.
 *
 * 2. TOKEN SIGNING (`TOKEN_SECRET`)
 *    Signs the OAuth-style bearer tokens presented by AI clients to `/mcp` and
 *    the short-lived tokens issued by `/token`. It is a server-only secret that
 *    never leaves the relay.
 *
 * 3. ENVELOPE SIGNING (`ENVELOPE_SIGNING_SECRET`)
 *    HMAC-SHA256 key used by the relay to sign the `welcome.authEnvelope` that
 *    authorizes a specific workspace set for a specific extension session, and
 *    by the extension to verify it in `ToolRegistry.bindSession()`.
 *
 * The cross-machine requirement: the extension runs on the developer's laptop
 * and must be able to verify the envelope, so this key has to reach the
 * extension through the pairing file, which is delivered out-of-band (the
 * `codebridge://pair/...` flow) and stored in VS Code SecretStorage.
 *
 * Resolution order:
 *   - Relay: `env.ENVELOPE_SIGNING_SECRET` if configured, else `env.TOKEN_SECRET`.
 *   - Extension: `codebridge.envelopeSigningKey` in SecretStorage if configured,
 *     else the paired device key (single-secret deployment).
 *
 * The envelope carries a non-secret `kid` = `envelopeKeyId(key)` (first 8 hex
 * chars of `sha256(key)`) so the extension can select the exact key without
 * transmitting it. There is deliberately NO hardcoded fallback: an unset or
 * insecure secret makes signing/verification fail closed.
 */

export const INSECURE_SIGNING_SECRETS = new Set([
  'dev-secret-key',
  'default-token-secret',
  'default-token-secret-change-me',
]);

export function isInsecureSigningSecret(value: unknown): boolean {
  return typeof value !== 'string' || value.length < 16 || INSECURE_SIGNING_SECRETS.has(value);
}

/** Non-secret key id: sha256(secret) first 8 hex chars. */
export function envelopeKeyId(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').substring(0, 8);
}

/**
 * Canonical signed payload for an authorization envelope.
 * `kid` is intentionally excluded: it identifies the key, it is not signed data.
 */
export function envelopePayload(
  sessionId: string,
  tenantId: string | null | undefined,
  expiresAt: number,
  nonce: string,
  projects: unknown
): string {
  return `${sessionId}:${tenantId || ''}:${expiresAt}:${nonce}:${JSON.stringify(projects)}`;
}

/**
 * Accept a single string (single-secret deployment) or a key ring object and
 * return the usable keys in priority order.
 */
export function resolveSigningKeys(input: unknown): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && !isInsecureSigningSecret(v) && !out.includes(v)) out.push(v);
  };
  if (typeof input === 'string') {
    push(input);
  } else if (input && typeof input === 'object') {
    const ring = input as Record<string, unknown>;
    push(ring['envelopeSigningKey']);
    push(ring['signingKey']);
    push(ring['tokenSecret']);
    push(ring['deviceKey']);
  }
  return out;
}
