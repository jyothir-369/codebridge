import http from 'node:http';
import { handle } from '../../core/router.js';
import { Ports, ToolDef, AuditEntry, KeyValue, RelayConfig } from '../../core/ports.js';
import { DEFAULT_TOOLS } from '../../core/mcp.js';
import { CallFrame, ResultFrame, ErrorFrame } from '@codebridge/shared';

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

export class StubPorts implements Ports {
  config: RelayConfig = {};
  store: KeyValue = new InMemoryStore();
  private auditLogs: AuditEntry[] = [];

  isOnline(): boolean {
    return true;
  }

  cachedTools(): ToolDef[] | null {
    return DEFAULT_TOOLS;
  }

  now(): number {
    return Date.now();
  }

  randomId(prefix: string): string {
    return prefix + Math.random().toString(16).substring(2, 10);
  }

  audit(entry: AuditEntry): void {
    this.auditLogs.push(entry);
    console.log(`[Audit] ${new Date(entry.at).toISOString()} tool=${entry.tool}`);
  }

  async forward(call: CallFrame): Promise<ResultFrame | ErrorFrame> {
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
                  status: 'Phase 2 stub repository map',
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

export function createServer(ports: Ports = new StubPorts(), port = 8787): http.Server {
  const server = http.createServer(async (req, res) => {
    try {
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

  return server;
}

if (process.argv[1] && process.argv[1].endsWith('server.ts')) {
  const port = process.env['PORT'] ? parseInt(process.env['PORT'], 10) : 8787;
  const server = createServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`CodeBridge local relay listening on http://127.0.0.1:${port}`);
  });
}
