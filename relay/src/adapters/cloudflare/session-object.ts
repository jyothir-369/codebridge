import { DurableObject } from 'cloudflare:workers';
import { Ports, ToolDef, AuditEntry, KeyValue, RelayConfig } from '../../core/ports.js';
import { DEFAULT_TOOLS } from '../../core/mcp.js';
import { CallFrame, ResultFrame, ErrorFrame } from '@codebridge/shared';
import { handle } from '../../core/router.js';
import crypto from 'node:crypto';

declare global {
  class WebSocketRequestResponsePair {
    constructor(request: string, response: string);
  }
}

export class DurableKeyValue implements KeyValue {
  constructor(private sql: SqlStorage) {}

  get(key: string): string | null {
    const row = this.sql.exec(
      'SELECT value FROM kv WHERE key = ?',
      key
    ).toArray()[0] as { value: string } | undefined;
    return row ? row.value : null;
  }

  set(key: string, value: string): void {
    this.sql.exec(
      'INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)',
      key,
      value
    );
  }

  delete(key: string): void {
    this.sql.exec('DELETE FROM kv WHERE key = ?', key);
  }
}

export class SessionObject extends DurableObject implements Ports {
  config: RelayConfig = {
    allowedRedirectHosts: ['localhost', '127.0.0.1'],
  };
  store: KeyValue;
  public clientName?: string;
  private pendingCalls = new Map<string, { resolve: (res: ResultFrame | ErrorFrame) => void; reject: (err: unknown) => void; timer: any }>();

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
    `);
    this.store = new DurableKeyValue(ctx.storage.sql);

    try {
      if (typeof WebSocketRequestResponsePair !== 'undefined' && typeof (ctx as any).setWebSocketAutoResponse === 'function') {
        (ctx as any).setWebSocketAutoResponse(
          new WebSocketRequestResponsePair(
            JSON.stringify({ type: 'ping', v: 1 }),
            JSON.stringify({ type: 'pong', v: 1 })
          )
        );
      }
    } catch {}

    if (env['DEV_MODE'] === '1' || env['DEV_MODE'] === 'true') {
      this.config.devMode = '1';
      this.config.devDeviceKey = (env['DEV_DEVICE_KEY'] as string) || 'dev-secret-key';
      this.config.tokenSecret = (env['TOKEN_SECRET'] as string) || 'default-token-secret-change-me';
    }
    if (env['DEVICE_KEY_HASH'] && typeof env['DEVICE_KEY_HASH'] === 'string') {
      this.config.deviceKeyHash = env['DEVICE_KEY_HASH'];
    }
    if (env['DEV_DEVICE_KEY'] && typeof env['DEV_DEVICE_KEY'] === 'string') {
      this.config.devDeviceKey = env['DEV_DEVICE_KEY'];
    }
    if (env['TOKEN_SECRET'] && typeof env['TOKEN_SECRET'] === 'string') {
      this.config.tokenSecret = env['TOKEN_SECRET'];
    }
    if (env['OWNER_PASS_HASH'] && typeof env['OWNER_PASS_HASH'] === 'string') {
      this.config.ownerPassHash = env['OWNER_PASS_HASH'];
    }
    if (env['ALLOWED_REDIRECT_HOSTS'] && typeof env['ALLOWED_REDIRECT_HOSTS'] === 'string') {
      this.config.allowedRedirectHosts = (env['ALLOWED_REDIRECT_HOSTS'] as string).split(',');
    }
  }

  isOnline(): boolean {
    const sockets = this.ctx.getWebSockets();
    return sockets.length > 0;
  }

  cachedTools(): ToolDef[] | null {
    try {
      const row = this.ctx.storage.sql.exec(
        'SELECT value FROM kv WHERE key = ?',
        'cached_tools'
      ).toArray()[0] as { value: string } | undefined;
      if (row && row.value) {
        return JSON.parse(row.value) as ToolDef[];
      }
    } catch {}
    return DEFAULT_TOOLS;
  }

  now(): number {
    return Date.now();
  }

  randomId(prefix: string): string {
    return prefix + crypto.randomUUID();
  }

  audit(entry: AuditEntry): void {
    console.log(`[Cloudflare Audit] tool=${entry.tool} at=${entry.at}`);
  }

  async forward(call: CallFrame): Promise<ResultFrame | ErrorFrame> {
    const sockets = this.ctx.getWebSockets();
    const socket = sockets[sockets.length - 1]; // newest connection
    if (!socket) {
      return {
        type: 'error',
        v: 1,
        id: call.id,
        code: 'offline',
        message: 'CodeBridge relay is offline (VS Code extension not connected)',
      };
    }

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.pendingCalls.delete(call.id);
        resolve({
          type: 'error',
          v: 1,
          id: call.id,
          code: 'timeout',
          message: 'Tool call timed out waiting for laptop response',
        });
      }, 30000);

      this.pendingCalls.set(call.id, { resolve, reject: () => {}, timer: timeout });

      try {
        socket.send(JSON.stringify(call));
      } catch (err) {
        clearTimeout(timeout);
        this.pendingCalls.delete(call.id);
        resolve({
          type: 'error',
          v: 1,
          id: call.id,
          code: 'internal',
          message: `Failed to send call to laptop: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });
  }

  private wsAuthStates = new Map<WebSocket, { authenticated: boolean; timer: any; sessionId: string }>();

  private initWebSocketAuth(serverWs: WebSocket, sessionId: string, preAuthenticated: boolean) {
    let authTimeout: any = null;
    if (!preAuthenticated) {
      authTimeout = setTimeout(() => {
        const state = this.wsAuthStates.get(serverWs);
        if (state && !state.authenticated) {
          try {
            serverWs.send(JSON.stringify({ type: 'error', v: 1, id: 'auth-timeout', code: 'not_allowed', message: 'Authentication timeout' }));
            serverWs.close(4001, 'auth_timeout');
          } catch {}
          this.wsAuthStates.delete(serverWs);
        }
      }, 5000);
    } else {
      try {
        serverWs.send(JSON.stringify({
          type: 'welcome',
          v: 1,
          session: sessionId,
          heartbeatMs: 25000,
          relayVersion: '1.0.0',
        }));
      } catch {}
    }

    this.wsAuthStates.set(serverWs, {
      authenticated: preAuthenticated,
      timer: authTimeout,
      sessionId,
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/connect') {
      const upgrade = request.headers.get('Upgrade');
      if (upgrade !== 'websocket') {
        return new Response('Expected Upgrade: websocket', { status: 426 });
      }

      const providedKey = url.searchParams.get('deviceKey') || request.headers.get('Authorization')?.replace('Bearer ', '');
      const deviceKeyHash = this.config.deviceKeyHash;
      const devMode = this.config.devMode === '1' || this.config.devMode === true;
      if (!deviceKeyHash && !devMode && !this.config.devDeviceKey) {
        return new Response('503 Not configured: missing DEVICE_KEY_HASH', { status: 503 });
      }

      let preAuthenticated = false;
      if (providedKey) {
        if (deviceKeyHash) {
          const hash = crypto.createHash('sha256').update(providedKey).digest('hex');
          if (hash !== deviceKeyHash) {
            return new Response('Unauthorized', { status: 401 });
          }
          preAuthenticated = true;
        } else {
          const devKey = this.config.devDeviceKey || 'dev-secret-key';
          if (providedKey !== devKey) {
            return new Response('Unauthorized', { status: 401 });
          }
          preAuthenticated = true;
        }
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      if (preAuthenticated) {
        for (const old of this.ctx.getWebSockets()) {
          try {
            old.send(JSON.stringify({ type: 'bye', v: 1, reason: 'replaced by new connection' }));
            old.close(1000, 'replaced');
          } catch {}
        }
      }
      this.ctx.acceptWebSocket(server);

      const sessionId = this.randomId('s-');
      this.initWebSocketAuth(server, sessionId, preAuthenticated);

      return new Response(null, {
        status: 101,
        // @ts-expect-error webSocket response init property for Cloudflare Workers
        webSocket: client,
      });
    }

    return await handle(request, this);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      const authState = this.wsAuthStates.get(ws);

      if (authState && !authState.authenticated) {
        try {
          const frame = JSON.parse(text);
          if (frame.type === 'auth') {
            const providedKey = frame.deviceKey;
            const deviceKeyHash = this.config.deviceKeyHash;
            const devMode = this.config.devMode === '1' || this.config.devMode === true;
            let isValid = false;

            if (deviceKeyHash) {
              const hash = crypto.createHash('sha256').update(providedKey || '').digest('hex');
              if (hash === deviceKeyHash) isValid = true;
            } else if (devMode || this.config.devDeviceKey) {
              const devKey = this.config.devDeviceKey || 'dev-secret-key';
              if (providedKey === devKey) isValid = true;
            } else {
              isValid = true;
            }

            if (isValid) {
              authState.authenticated = true;
              if (authState.timer) {
                clearTimeout(authState.timer);
                authState.timer = null;
              }
              for (const old of this.ctx.getWebSockets()) {
                if (old !== ws) {
                  try {
                    old.send(JSON.stringify({ type: 'bye', v: 1, reason: 'replaced by new connection' }));
                    old.close(1000, 'replaced');
                  } catch {}
                }
              }
              ws.send(JSON.stringify({
                type: 'welcome',
                v: 1,
                session: authState.sessionId,
                heartbeatMs: 25000,
                relayVersion: '1.0.0',
              }));
              return;
            }
          }
        } catch {}

        if (authState.timer) clearTimeout(authState.timer);
        try {
          ws.send(JSON.stringify({ type: 'error', v: 1, id: 'auth-fail', code: 'not_allowed', message: 'Unauthorized or missing auth frame' }));
          ws.close(4001, 'unauthorized');
        } catch {}
        this.wsAuthStates.delete(ws);
        return;
      }

      const frame = JSON.parse(text);

      if (frame.type === 'result' || frame.type === 'error') {
        const pending = this.pendingCalls.get(frame.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(frame.id);
          pending.resolve(frame);
        }
      } else if (frame.type === 'hello') {
        if (frame.tools && Array.isArray(frame.tools)) {
          this.ctx.storage.sql.exec(
            'INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)',
            'cached_tools',
            JSON.stringify(frame.tools)
          );
        }
        if (frame.clientInfo?.name) {
          this.clientName = frame.clientInfo.name;
        }
      }
    } catch (err) {
      console.error('Error handling webSocketMessage:', err);
    }
  }

  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    const authState = this.wsAuthStates.get(ws);
    if (authState && authState.timer) {
      clearTimeout(authState.timer);
    }
    this.wsAuthStates.delete(ws);

    if (_reason === 'replaced') return; // an older window was swapped out; calls to the new one are unaffected
    for (const [id, pending] of this.pendingCalls.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({
        type: 'error',
        v: 1,
        id,
        code: 'offline',
        message: 'WebSocket disconnected while waiting for response',
      });
    }
    this.pendingCalls.clear();
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await this.webSocketClose(ws, 1006, String(error), false);
  }
}
