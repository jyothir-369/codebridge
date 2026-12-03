import { Ports } from './ports.js';
import { verifyToken } from '../auth/tokens.js';

export async function guardRequest(request: Request, ports: Ports): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const baseUrl = `${url.protocol}//${url.host}`;
  const tokenSecret = ports.config.tokenSecret || 'default-token-secret-change-me';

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

    // Rate limit check: 60/min per client or IP
    const clientId = (claims['client'] as string) || request.headers.get('x-forwarded-for') || 'local-client';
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
  }

  return null;
}
