import http from 'node:http';
import url from 'node:url';
import crypto from 'node:crypto';
import { handle } from '../../core/router.js';
import { Ports, ToolDef, AuditEntry, KeyValue, RelayConfig } from '../../core/ports.js';
import { DEFAULT_TOOLS } from '../../core/mcp.js';
import { CallFrame, ResultFrame, ErrorFrame, Frame } from '@codebridge/shared';
import { SessionManager } from '../../core/session.js';
import { handleWebSocketUpgrade } from './websocket.js';
import { resolveApprovalRequest } from '../../core/approval.js';

class InMemoryStore implements KeyValue {
  private store = new Map<string, string>();
  get(key: string): string | null {
    return this.store.get(key) || null;
  }
  set(key: string, value: string): void {
    this.store.set(key, value);
  }
  delete(key: string): void {
    this.store.delete(key);
  }
}

export class NodePorts implements Ports {
  config: RelayConfig = {
    devMode: process.env['DEV_MODE'] === '1' || process.env['DEV_MODE'] === 'true' ? '1' : undefined,
    ...(process.env['DEVICE_KEY_HASH'] ? { deviceKeyHash: process.env['DEVICE_KEY_HASH'] } : {}),
    ...(process.env['DEV_MODE'] === '1' || process.env['DEV_MODE'] === 'true' ? { devDeviceKey: process.env['DEV_DEVICE_KEY'] || 'dev-secret-key', tokenSecret: process.env['TOKEN_SECRET'] || 'default-token-secret-change-me' } : {}),
    ...(process.env['TOKEN_SECRET'] ? { tokenSecret: process.env['TOKEN_SECRET'] } : {}),
    ...(process.env['OWNER_PASS_HASH'] ? { ownerPassHash: process.env['OWNER_PASS_HASH'] } : {}),
    allowedRedirectHosts: process.env['ALLOWED_REDIRECT_HOSTS'] ? process.env['ALLOWED_REDIRECT_HOSTS'].split(',') : ['localhost', '127.0.0.1'],
  };
  store: KeyValue = new InMemoryStore();
  public sessionManager = new SessionManager();
  private auditLogs: AuditEntry[] = [];
  public projectRoot?: string;

  isOnline(): boolean {
    return this.sessionManager.isOnline();
  }

  cachedTools(): ToolDef[] | null {
    const cached = this.sessionManager.getCachedTools();
    if (cached && Array.isArray(cached) && cached.length > 0) {
      return cached as ToolDef[];
    }
    return DEFAULT_TOOLS;
  }

  now(): number {
    return Date.now();
  }

  randomId(prefix: string): string {
    return prefix + crypto.randomUUID();
  }

  audit(entry: AuditEntry): void {
    this.auditLogs.push(entry);
    console.log(`[Audit] ${new Date(entry.at).toISOString()} tool=${entry.tool}`);
  }

  async forward(call: CallFrame): Promise<ResultFrame | ErrorFrame> {
    if (this.isOnline()) {
      return await this.sessionManager.forward(call);
    }

    // Fallback stub handling for unit tests when offline
    if (call.tool === 'echo') {
      const text = call.args['text'] !== undefined ? String(call.args['text']) : JSON.stringify(call.args);
      return {
        type: 'result',
        v: 1,
        id: call.id,
        ok: true,
        data: {
          content: [
            {
              type: 'text',
              text,
            },
          ],
        },
      };
    }

    if (call.tool === 'resolve_approval') {
      try {
        const rootPath = this.projectRoot;
        if (!rootPath) {
          return {
            type: 'error',
            v: 1,
            id: call.id,
            code: 'not_allowed',
            message: 'Project root not configured for approvals',
          };
        }
        const args = call.args || {};
        if (args['decidedBy'] !== undefined || args['clientInfo'] !== undefined || (args['args'] && typeof args['args'] === 'object' && (args['args'] as any)['clientInfo'])) {
          return {
            type: 'error',
            v: 1,
            id: call.id,
            code: 'not_allowed',
            message: 'not_allowed: Caller-controlled identity claims in tool arguments (decidedBy / clientInfo) are prohibited and cannot authorize approvals',
          };
        }
        const requestId = String(args['requestId'] || '');
        const decision = String(args['decision'] || '') as 'approved' | 'denied';
        const client = call.client;
        if (!client || typeof client !== 'string' || !client.trim()) {
          return {
            type: 'error',
            v: 1,
            id: call.id,
            code: 'not_allowed',
            message: 'not_allowed: Client connection identity is mandatory (fail closed)',
          };
        }
        const decidedBy = client;
        const updated = resolveApprovalRequest(rootPath, requestId, decision, decidedBy, client);
        if (!updated) {
          return {
            type: 'error',
            v: 1,
            id: call.id,
            code: 'not_found',
            message: `Approval request ${requestId} not found`,
          };
        }
        return {
          type: 'result',
          v: 1,
          id: call.id,
          ok: true,
          data: {
            content: [{ type: 'text', text: JSON.stringify(updated) }],
          },
        };
      } catch (err: any) {
        return {
          type: 'error',
          v: 1,
          id: call.id,
          code: 'not_allowed',
          message: err?.message || String(err),
        };
      }
    }

    if (call.tool === 'repo_map') {
      return {
        type: 'result',
        v: 1,
        id: call.id,
        ok: true,
        data: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  stack: ['TypeScript', 'Node.js'],
                  modules: ['shared', 'relay', 'extension'],
                  sampleFilesCount: 15,
                  status: 'Stub repository map',
                },
                null,
                2
              ),
            },
          ],
        },
      };
    }

    return {
      type: 'error',
      v: 1,
      id: call.id,
      code: 'unknown_tool',
      message: `Unknown stub tool: ${call.tool}`,
    };
  }
}

export function createServer(ports: NodePorts = new NodePorts(), port = 8787): http.Server {
  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = url.parse(req.url || '/', true);
      const pathname = parsedUrl.pathname;

      if (pathname === '/health') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ status: 'ok', time: ports.now(), online: ports.isOnline() }));
        return;
      }

      const protocol = 'http';
      const host = req.headers.host || `127.0.0.1:${port}`;
      const fullUrl = `${protocol}://${host}${req.url || '/'}`;

      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value !== undefined) {
          if (Array.isArray(value)) {
            for (const v of value) headers.append(key, v);
          } else {
            headers.set(key, value);
          }
        }
      }

      let body: Buffer | undefined = undefined;
      const method = req.method || 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        body = Buffer.concat(chunks);
      }

      const requestInit: RequestInit = {
        method,
        headers,
        ...(body && body.length > 0 ? { body: body as BodyInit } : {}),
      };

      const webReq = new Request(fullUrl, requestInit);

      const webRes = await handle(webReq, ports);

      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });

      const resBuffer = Buffer.from(await webRes.arrayBuffer());
      res.end(resBuffer);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: { code: -32603, message: `Internal server error: ${msg}` } }));
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = url.parse(req.url || '', true);
    if (parsedUrl.pathname === '/connect') {
      const queryKey = parsedUrl.query['deviceKey'] as string | undefined;
      const authHeader = req.headers['authorization'];
      let providedKey = queryKey;
      if (!providedKey && authHeader && authHeader.startsWith('Bearer ')) {
        providedKey = authHeader.substring(7);
      }

      const deviceKeyHash = process.env['DEVICE_KEY_HASH'] || ports.config.deviceKeyHash;
      const devMode = ports.config.devMode === '1' || ports.config.devMode === true || process.env['DEV_MODE'] === '1';
      if (!deviceKeyHash && !devMode && !ports.config.devDeviceKey) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\nMissing DEVICE_KEY_HASH');
        socket.destroy();
        return;
      }

      let preAuthenticated = false;
      if (providedKey) {
        if (deviceKeyHash) {
          const providedHash = crypto.createHash('sha256').update(providedKey).digest('hex');
          if (providedHash === deviceKeyHash) {
            preAuthenticated = true;
          } else {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
        } else {
          const devKey = process.env['DEV_DEVICE_KEY'] || ports.config.devDeviceKey || 'dev-secret-key';
          if (providedKey === devKey) {
            preAuthenticated = true;
          } else {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
        }
      }

      handleWebSocketUpgrade(req, socket as import('node:net').Socket, head, undefined, undefined, (conn) => {
        const sessionId = ports.randomId('s-');
        ports.sessionManager.handleConnect(conn, sessionId, ports.config, preAuthenticated);
        if (preAuthenticated) {
          const welcomeFrame: Frame = {
            type: 'welcome',
            v: 1,
            session: sessionId,
            heartbeatMs: 25000,
            relayVersion: '1.0.0',
          };
          conn.send(welcomeFrame);
        }
      });
    } else {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    }
  });

  return server;
}

export { NodePorts as StubPorts };

if (process.argv[1] && process.argv[1].endsWith('server.ts')) {
  const port = process.env['PORT'] ? parseInt(process.env['PORT'], 10) : 8787;
  const host = process.env['HOST_PUBLIC'] === '1' ? '0.0.0.0' : '127.0.0.1';
  const server = createServer();
  server.listen(port, host, () => {
    console.log(`CodeBridge relay listening on http://${host}:${port}`);
  });
}
