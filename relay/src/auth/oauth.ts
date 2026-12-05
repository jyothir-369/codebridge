import { Ports } from '../core/ports.js';
import { signToken, verifyToken, generateSecret, verifyPassphrase, base64UrlEncode } from './tokens.js';
import { renderLoginPage, renderConsentPage } from './pages.js';

const SESSION_COOKIE_NAME = 'codebridge_session';

export async function handleOAuthRequest(request: Request, ports: Ports): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const baseUrl = `${url.protocol}//${url.host}`;
  const tokenSecret = ports.config.tokenSecret!;

  // 1. POST /register (RFC 7591)
  if (path === '/register' && method === 'POST') {
    try {
      const body = await request.json() as { client_name?: string; redirect_uris?: string[] };
      const redirectUris = body.redirect_uris || [];
      const allowedHosts = ports.config.allowedRedirectHosts || [];
      const devMode = ports.config.devMode === '1' || ports.config.devMode === true;

      for (const uriStr of redirectUris) {
        let uri: URL;
        try {
          uri = new URL(uriStr);
        } catch {
          return new Response(JSON.stringify({ error: 'invalid_redirect_uri', error_description: 'Malformed redirect_uri' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        const isLoopback = uri.hostname === 'localhost' || uri.hostname === '127.0.0.1';
        const isAllowedHost = allowedHosts.includes(uri.hostname);

        if (isLoopback) {
          if (uri.protocol !== 'https:' && uri.protocol !== 'http:') {
            return new Response(JSON.stringify({ error: 'invalid_redirect_uri', error_description: 'Loopback URI must use http or https' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            });
          }
        } else if (isAllowedHost) {
          if (uri.protocol !== 'https:') {
            return new Response(JSON.stringify({ error: 'invalid_redirect_uri', error_description: 'Https only for ALLOWED_REDIRECT_HOSTS' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            });
          }
        } else {
          return new Response(JSON.stringify({ error: 'invalid_redirect_uri', error_description: `Host ${uri.hostname} not allowed` }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }

      // Stateless signed client_id encoding redirect_uris and name
      const clientPayload = {
        sub: ports.randomId('client-'),
        client_name: body.client_name || 'AI Client',
        redirect_uris: redirectUris,
        exp: Math.floor(Date.now() / 1000) + 365 * 86400, // 1 year
      };
      const clientId = await signToken(clientPayload, tokenSecret);

      const resBody = {
        client_id: clientId,
        client_name: clientPayload.client_name,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        redirect_uris: redirectUris,
        token_endpoint_auth_method: 'none',
      };

      return new Response(JSON.stringify(resBody), {
        status: 201,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    } catch {
      return new Response(JSON.stringify({ error: 'invalid_request', error_description: 'Invalid JSON body' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  // 2. GET /authorize
  if (path === '/authorize' && method === 'GET') {
    const clientId = url.searchParams.get('client_id');
    const redirectUri = url.searchParams.get('redirect_uri');
    const responseType = url.searchParams.get('response_type');
    const codeChallenge = url.searchParams.get('code_challenge');
    const codeChallengeMethod = url.searchParams.get('code_challenge_method');
    const state = url.searchParams.get('state') || '';
    const resource = url.searchParams.get('resource') || `${baseUrl}/mcp`;

    if (!clientId || !redirectUri || responseType !== 'code' || !codeChallenge || codeChallengeMethod !== 'S256') {
      return new Response('Invalid authorization request parameters', { status: 400 });
    }

    // Verify client_id
    const clientClaims = await verifyToken(clientId, tokenSecret);
    if (!clientClaims || !Array.isArray(clientClaims['redirect_uris'])) {
      return new Response('Invalid or expired client_id', { status: 400 });
    }

    const redirectUris = clientClaims['redirect_uris'] as string[];
    if (!redirectUris.includes(redirectUri)) {
      return new Response('redirect_uri does not match registered URIs', { status: 400 });
    }

    // Check if owner is logged in via cookie/session store
    const cookieHeader = request.headers.get('cookie') || '';
    const sessionToken = extractCookie(cookieHeader, SESSION_COOKIE_NAME);
    const isLoggedIn = sessionToken ? await verifyToken(sessionToken, tokenSecret) : null;

    if (!isLoggedIn) {
      // Render Login Page
      return new Response(renderLoginPage(), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    // Render Consent Page
    const clientName = (clientClaims['client_name'] as string) || 'AI Client';
    const projects = ['sample-project', 'codebridge']; // or get from workspace/projects if available
    return new Response(
      renderConsentPage(clientName, projects, clientId, redirectUri, codeChallenge, state, resource),
      {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }
    );
  }

  // 3. POST /authorize (Handle login form or consent form)
  if (path === '/authorize' && method === 'POST') {
    let formData: URLSearchParams;
    try {
      const text = await request.text();
      formData = new URLSearchParams(text);
    } catch {
      return new Response('Invalid form submission', { status: 400 });
    }

    const action = formData.get('action');

    // Handle Login submission
    if (action === 'login') {
      const passphrase = formData.get('passphrase') || '';
      const passHash = ports.config.ownerPassHash;

      // Rate limit: five failed attempts per 15-minute window.
      // Versioned key safely bypasses legacy counters without deleting storage.
      const ip = request.headers.get('x-forwarded-for') || 'local';
      const failKey = `login_fails:v2:${ip}`;
      const windowMs = 15 * 60 * 1000;
      const now = ports.now();

      const failStateRaw = await ports.store.get(failKey);
      let failCount = 0;
      let windowStart = now;

      if (failStateRaw) {
        try {
          const parsed = JSON.parse(failStateRaw) as {
            count?: number;
            windowStart?: number;
          };

          if (
            Number.isInteger(parsed.count) &&
            parsed.count! >= 0 &&
            typeof parsed.windowStart === 'number' &&
            Number.isFinite(parsed.windowStart) &&
            now - parsed.windowStart < windowMs &&
            now >= parsed.windowStart
          ) {
            failCount = parsed.count!;
            windowStart = parsed.windowStart;
          }
        } catch {
          // Invalid or legacy state starts a fresh window.
        }
      }

      if (failCount >= 5) {
        return new Response(renderLoginPage('Too many failed login attempts. Locked out for 15 minutes.'), {
          status: 429,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      const devMode = ports.config.devMode === '1' || ports.config.devMode === true;
      let valid = false;
      if (passHash) {
        valid = await verifyPassphrase(passphrase, passHash);
      } else if (devMode) {
        // Default dev fallback if no password hash is set and DEV_MODE=1
        valid = passphrase === 'admin' || passphrase === '';
      } else {
        return new Response('503 Not configured: missing OWNER_PASS_HASH', {
          status: 503,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      if (!valid) {
        await ports.store.set(failKey, JSON.stringify({ count: failCount + 1, windowStart }));
        return new Response(renderLoginPage('Invalid master passphrase.'), {
          status: 401,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      // Reset fails on success
      await ports.store.delete(failKey);

      // Issue session token (valid for 24 hours)
      const sessionPayload = { sub: 'owner', role: 'admin', exp: Math.floor(Date.now() / 1000) + 86400 };
      const sessionToken = await signToken(sessionPayload, tokenSecret);

      // Redirect back to GET /authorize with original search params (or re-read query string if preserved in form, or cookies)
      // Since POST can redirect to GET /authorize, we can set cookie and redirect back to referer or grab params
      // Better yet, include original query params in hidden fields or redirect to /authorize
      const referer = request.headers.get('referer') || `${baseUrl}/authorize`;
      return new Response(null, {
        status: 302,
        headers: {
          'Location': referer,
          'Set-Cookie': `${SESSION_COOKIE_NAME}=${sessionToken}; Path=/; HttpOnly; SameSite=Lax`,
        },
      });
    }

    // Handle Consent submission
    if (action === 'consent') {
      const consent = formData.get('consent');
      const clientId = formData.get('client_id') || '';
      const redirectUri = formData.get('redirect_uri') || '';
      const codeChallenge = formData.get('code_challenge') || '';
      const state = formData.get('state') || '';
      const resource = formData.get('resource') || `${baseUrl}/mcp`;

      if (consent !== 'allow') {
        const denyRedirect = `${redirectUri}?error=access_denied&state=${encodeURIComponent(state)}`;
        return new Response(null, {
          status: 302,
          headers: { 'Location': denyRedirect },
        });
      }

      // Generate short-lived (60s), single-use signed authorization code bound to client, redirect_uri, challenge, resource
      const codePayload = {
        sub: 'auth_code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        resource: resource,
        jti: generateSecret(16),
        exp: Math.floor(Date.now() / 1000) + 60, // 60 seconds
      };
      const authCode = await signToken(codePayload, tokenSecret);

      const successRedirect = `${redirectUri}?code=${encodeURIComponent(authCode)}&state=${encodeURIComponent(state)}`;
      return new Response(null, {
        status: 302,
        headers: { 'Location': successRedirect },
      });
    }

    return new Response('Unknown action', { status: 400 });
  }

  // 4. POST /token
  if (path === '/token' && method === 'POST') {
    let params: URLSearchParams;
    const contentType = request.headers.get('content-type') || '';
    try {
      if (contentType.includes('application/json')) {
        const jsonBody = await request.json() as Record<string, string>;
        params = new URLSearchParams(jsonBody);
      } else {
        const text = await request.text();
        params = new URLSearchParams(text);
      }
    } catch {
      return new Response(JSON.stringify({ error: 'invalid_request', error_description: 'Failed to parse token request' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const grantType = params.get('grant_type');

    if (grantType === 'authorization_code') {
      const code = params.get('code') || '';
      const codeVerifier = params.get('code_verifier') || '';
      const redirectUri = params.get('redirect_uri') || '';

      if (!code || !codeVerifier || !redirectUri) {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Missing required parameters' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Verify code token
      const codeClaims = await verifyToken(code, tokenSecret);
      if (!codeClaims) {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid or expired authorization code' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Check single-use jti in store
      const jti = codeClaims['jti'] as string;
      if (jti) {
        const used = await ports.store.get(`used_code:${jti}`);
        if (used) {
          return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Authorization code already used' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        await ports.store.set(`used_code:${jti}`, '1');
      }

      // Verify redirect_uri
      if (codeClaims['redirect_uri'] !== redirectUri) {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Verify PKCE S256
      const expectedChallenge = codeClaims['code_challenge'] as string;
      const verifierBuffer = new TextEncoder().encode(codeVerifier);
      const digestBuffer = await crypto.subtle.digest('SHA-256', verifierBuffer);
      const computedChallenge = base64UrlEncode(digestBuffer);

      if (computedChallenge !== expectedChallenge) {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE verification failed' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Issue access token and refresh token
      const clientId = codeClaims['client_id'] as string;
      const resource = codeClaims['resource'] as string;

      const accessTokenPayload = {
        sub: 'owner',
        aud: resource,
        client: clientId,
        scope: 'mcp',
        exp: Math.floor(Date.now() / 1000) + 3600, // 1 hour
      };
      const accessToken = await signToken(accessTokenPayload, tokenSecret);

      const refreshTokenPayload = {
        sub: 'owner',
        client: clientId,
        scope: 'mcp',
        jti: generateSecret(16),
        exp: Math.floor(Date.now() / 1000) + 30 * 86400, // 30 days
      };
      const refreshToken = await signToken(refreshTokenPayload, tokenSecret);

      return new Response(
        JSON.stringify({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: refreshToken,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }
      );
    }

    if (grantType === 'refresh_token') {
      const refreshToken = params.get('refresh_token') || '';
      if (!refreshToken) {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Missing refresh_token' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const refreshClaims = await verifyToken(refreshToken, tokenSecret);
      if (!refreshClaims || refreshClaims['sub'] !== 'owner') {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid or expired refresh_token' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const clientId = refreshClaims['client'] as string;
      const resource = `${baseUrl}/mcp`;

      const accessTokenPayload = {
        sub: 'owner',
        aud: resource,
        client: clientId,
        scope: 'mcp',
        exp: Math.floor(Date.now() / 1000) + 3600,
      };
      const newAccessToken = await signToken(accessTokenPayload, tokenSecret);

      const newRefreshTokenPayload = {
        sub: 'owner',
        client: clientId,
        scope: 'mcp',
        jti: generateSecret(16),
        exp: Math.floor(Date.now() / 1000) + 30 * 86400,
      };
      const newRefreshToken = await signToken(newRefreshTokenPayload, tokenSecret);

      return new Response(
        JSON.stringify({
          access_token: newAccessToken,
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: newRefreshToken,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }
      );
    }

    return new Response(JSON.stringify({ error: 'unsupported_grant_type' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return null;
}

function extractCookie(cookieHeader: string, name: string): string | null {
  const cookies = cookieHeader.split(';');
  for (const cookie of cookies) {
    const parts = cookie.trim().split('=');
    if (parts[0] === name && parts[1]) {
      return decodeURIComponent(parts[1]);
    }
  }
  return null;
}
