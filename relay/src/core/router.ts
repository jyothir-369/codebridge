import { Ports } from './ports.js';
import { handleMcpRequest } from './mcp.js';
import { handleDiscovery } from '../auth/discovery.js';
import { handleOAuthRequest } from '../auth/oauth.js';
import { guardRequest } from './guard.js';
import {
  JsonRpcResponse,
  makeError,
  JSONRPC_PARSE_ERROR,
  JSONRPC_INVALID_REQUEST,
} from '@codebridge/shared';

/**
 * If a response issued an MCP session identity, surface it as `Mcp-Session-Id`
 * so clients use the server-generated value on subsequent requests. Responses
 * that issue no identity receive no header.
 */
function issuedSessionHeaders(ports: Ports, responses: (JsonRpcResponse | null)[]): Record<string, string> {
  for (const res of responses) {
    const result = res?.result as { mcpSessionId?: unknown } | undefined;
    const issued = result && typeof result.mcpSessionId === 'string' ? result.mcpSessionId : null;
    if (issued && typeof ports.resolveMcpSession === 'function' && ports.resolveMcpSession(issued)) {
      return { 'Mcp-Session-Id': issued };
    }
  }
  return {};
}

export async function handle(request: Request, ports: Ports): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  const devMode = ports.config.devMode === '1' || ports.config.devMode === true;
  const requiresTokenSecret = path === '/mcp' || path === '/authorize' || path === '/token' || path === '/register';
  if (requiresTokenSecret && !ports.config.tokenSecret && !devMode) {
    return new Response('503 Not configured: missing TOKEN_SECRET', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  // 1. Discovery endpoints
  const discoveryRes = handleDiscovery(request, ports);
  if (discoveryRes) {
    return discoveryRes;
  }

  // 2. OAuth endpoints (/register, /authorize, /token)
  const oauthRes = await handleOAuthRequest(request, ports);
  if (oauthRes) {
    return oauthRes;
  }

  if (path === '/health') {
    if (method !== 'GET' && method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }
    return new Response(JSON.stringify({ status: 'ok', time: ports.now(), online: ports.isOnline() }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  if (path === '/mcp') {
    // 3. Guard check (authentication, rate limit)
    const guardRes = await guardRequest(request, ports);
    if (guardRes instanceof Response) {
      return guardRes;
    }
    if (!guardRes || typeof guardRes === 'object' && !('clientId' in guardRes)) {
      const resourceMetadataUrl = `${url.protocol}//${url.host}/.well-known/oauth-protected-resource`;
      return new Response(JSON.stringify({ error: 'unauthorized', message: 'Missing or invalid verified principal' }), {
        status: 401,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
        },
      });
    }
    const principal = guardRes as { clientId: string; tenantId: string | null };
    const clientId = principal.clientId.trim();
    if (!clientId) {
      const resourceMetadataUrl = `${url.protocol}//${url.host}/.well-known/oauth-protected-resource`;
      return new Response(JSON.stringify({ error: 'unauthorized', message: 'Missing verified client identity' }), {
        status: 401,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
        },
      });
    }

    if (method === 'GET') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { 'Allow': 'POST, OPTIONS' },
      });
    }

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, MCP-Protocol-Version, Mcp-Session-Id, Authorization',
        },
      });
    }

    if (method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    let bodyText = '';
    try {
      bodyText = await request.text();
    } catch {
      const errRes = makeError(null, JSONRPC_INVALID_REQUEST, 'Failed to read request body');
      return new Response(JSON.stringify(errRes), {
        status: 400,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    const bytes = Buffer.byteLength(bodyText, 'utf8');
    if (bytes > 65536) {
      const errRes = makeError(null, JSONRPC_INVALID_REQUEST, 'Request body exceeds 64 KB limit');
      return new Response(JSON.stringify(errRes), {
        status: 413,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      const errRes = makeError(null, JSONRPC_PARSE_ERROR, 'Parse error: invalid JSON');
      return new Response(JSON.stringify(errRes), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        const errRes = makeError(null, JSONRPC_INVALID_REQUEST, 'Empty batch request');
        return new Response(JSON.stringify(errRes), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }

      const results: (JsonRpcResponse | null)[] = [];
      for (const item of parsed) {
        const res = await handleMcpRequest(item, ports, principal, request);
        if (res !== null) {
          results.push(res);
        }
      }

      if (results.length === 0) {
        return new Response(null, { status: 202 });
      }

      return new Response(JSON.stringify(results), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...issuedSessionHeaders(ports, results),
        },
      });
    }

    const responseObj = await handleMcpRequest(parsed, ports, principal, request);
    if (responseObj === null) {
      return new Response(null, { status: 202 });
    }

    return new Response(JSON.stringify(responseObj), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        ...issuedSessionHeaders(ports, [responseObj]),
      },
    });
  }

  return new Response('Not Found', { status: 404 });
}
