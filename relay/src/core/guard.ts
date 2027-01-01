import { Ports } from './ports.js';
import { verifyToken } from '../auth/tokens.js';

export interface VerifiedPrincipal {
  /** Server-derived principal identity (from the verified token's client/sub claim). */
  clientId: string;
  /** Verified tenant claim, if the token carries one. Never caller-supplied. */
  tenantId: string | null;
}

function extractVerifiedTenant(claims: Record<string, unknown>): string | null {
  const raw = claims['tenantId'] !== undefined ? claims['tenantId'] : claims['tenant'];
  return typeof raw === 'string' && raw.trim() ? raw : null;
}

export async function guardRequest(request: Request, ports: Ports): Promise<Response | VerifiedPrincipal | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const baseUrl = `${url.protocol}//${url.host}`;
  const tokenSecret = ports.config.tokenSecret || '';

  if (path === '/mcp') {
    const authHeader = request.headers.get('authorization') || '';
    if (!authHeader.startsWith('Bearer ')) {
      const resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
      return new Response(JSON.stringify({ error: 'unauthorized', message: 'Missing Bearer token' }), {
        status: 401,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
        },
      });
    }

    const token = authHeader.substring(7);
    const expectedAud = `${baseUrl}/mcp`;
    const claims = await verifyToken(token, tokenSecret, expectedAud);

    if (!claims) {
      const resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
      return new Response(JSON.stringify({ error: 'invalid_token', message: 'Invalid or expired Bearer token or wrong audience' }), {
        status: 401,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
        },
      });
    }

    const hasClient = 'client' in claims;
    const rawClient = claims['client'];
    const hasSub = 'sub' in claims;
    const rawSub = claims['sub'];
    let clientId: string | undefined;

    if (hasClient) {
      if (rawClient !== null && typeof rawClient === 'string') {
        const trimmed = rawClient.trim();
        if (trimmed.length > 0) {
          clientId = trimmed;
        } else {
          const resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
          return new Response(JSON.stringify({ error: 'invalid_token', message: 'Token has blank client identity' }), {
            status: 401,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
            },
          });
        }
      } else {
        const resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
        return new Response(JSON.stringify({ error: 'invalid_token', message: 'Token has malformed or null client identity' }), {
          status: 401,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
          },
        });
      }
    }

    if (hasSub) {
      if (rawSub !== null && typeof rawSub === 'string') {
        const trimmed = rawSub.trim();
        if (trimmed.length > 0) {
          if (!clientId) {
            clientId = trimmed;
          }
        } else {
          const resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
          return new Response(JSON.stringify({ error: 'invalid_token', message: 'Token has blank subject identity' }), {
            status: 401,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
            },
          });
        }
      } else {
        const resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
        return new Response(JSON.stringify({ error: 'invalid_token', message: 'Token has malformed or null subject identity' }), {
          status: 401,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
          },
        });
      }
    }

    if (!clientId) {
      const resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
      return new Response(JSON.stringify({ error: 'invalid_token', message: 'Token lacks valid client or subject identity' }), {
        status: 401,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
        },
      });
    }

    // Rate limit check: 60/min per client or IP
    const minuteBucket = Math.floor(Date.now() / 60000);
    const rateKey = `rate_limit:${clientId}:${minuteBucket}`;
    const countStr = await ports.store.get(rateKey);
    const count = countStr ? parseInt(countStr, 10) : 0;

    if (count >= 60) {
      return new Response(JSON.stringify({ error: 'rate_limit_exceeded', message: 'Rate limit of 60 requests/min exceeded' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    await ports.store.set(rateKey, String(count + 1));
    return { clientId, tenantId: extractVerifiedTenant(claims) };
  }

  return null;
}
