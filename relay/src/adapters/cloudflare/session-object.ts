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
    try {
      const stmt = this.sql.prepare('SELECT value FROM kv WHERE key = ?');
      const row = stmt.bind(key).first() as { value: string } | null;
      return row ? row.value : null;
    } catch {
      return null;
    }
  }
  set(key: string, value: string): void {
    const stmt = this.sql.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)');
    stmt.bind(key, value).run();
  }
  delete(key: string): void {
    const stmt = this.sql.prepare('DELETE FROM kv WHERE key = ?');
    stmt.bind(key).run();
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
      const row = this.ctx.storage.sql.prepare('SELECT value FROM kv WHERE key = ?').bind('cached_tools').first() as { value: string } | null;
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
    const socket = sockets[0];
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
      if (!deviceKeyHash && !this.config.devMode) {
        return new Response('503 Not configured: missing DEVICE_KEY_HASH', { status: 503 });
      }
      if (deviceKeyHash) {
        const hash = crypto.createHash('sha256').update(providedKey || '').digest('hex');
        if (hash !== deviceKeyHash) {
          return new Response('Unauthorized', { status: 401 });
        }
      } else {
        const devKey = this.config.devDeviceKey;
        if (devKey && providedKey !== devKey) {
          return new Response('Unauthorized', { status: 401 });
        }
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      this.ctx.acceptWebSocket(server);

      const sessionId = this.randomId('s-');
      server.send(JSON.stringify({
        type: 'welcome',
        v: 1,
        session: sessionId,
        heartbeatMs: 25000,
      }));

      return new Response(null, {
        status: 101,
        // @ts-expect-error webSocket response init property for Cloudflare Workers
        webSocket: client,
      });
    }

    return await handle(request, this);
  }

  async webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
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
          this.ctx.storage.sql.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').bind('cached_tools', JSON.stringify(frame.tools)).run();
        }
        if (frame.clientInfo?.name) {
          this.clientName = frame.clientInfo.name;
        }
      }
    } catch (err) {
      console.error('Error handling webSocketMessage:', err);
    }
  }

  async webSocketClose(_ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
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
