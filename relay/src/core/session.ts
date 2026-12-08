import { CallFrame, ChunkFrame, ErrorFrame, HelloFrame, ResultFrame, Frame, TOOL_RESPONSE_MAX } from '@codebridge/shared';
import { WebSocketConnection } from '../adapters/node/websocket.js';
import crypto from 'node:crypto';

interface PendingCall {
  resolve: (frame: ResultFrame | ErrorFrame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  chunks: Map<number, string>;
  totalChunks?: number;
}

export class SessionManager {
  private activeConn: WebSocketConnection | null = null;
  private activeSessionId: string | null = null;
  private activeDevice: string | null = null;
  private cachedToolsList: unknown[] | null = null;
  private pendingCalls = new Map<string, PendingCall>();

  constructor() {}

  public isOnline(): boolean {
    return this.activeConn !== null && !this.activeConn.socket.destroyed;
  }

  public getCachedTools(): unknown[] | null {
    return this.cachedToolsList;
  }

  public handleConnect(conn: WebSocketConnection, sessionId: string, config: any = {}, preAuthenticated = true) {
    let authenticated = preAuthenticated;
    let authTimeout: NodeJS.Timeout | null = null;

    if (authenticated) {
      if (this.activeConn) {
        try {
          this.activeConn.send({ type: 'bye', v: 1, reason: 'replaced by new connection' });
          this.activeConn.close('replaced');
        } catch {}
      }
      this.activeConn = conn;
      this.activeSessionId = sessionId;
    } else {
      authTimeout = setTimeout(() => {
        if (!authenticated) {
          try {
            conn.send({ type: 'error', v: 1, id: 'auth-timeout', code: 'not_allowed', message: 'Authentication timeout' });
            conn.close('auth_timeout');
          } catch {}
        }
      }, 5000);
    }

    conn.onMessage((frame: Frame) => {
      if (!authenticated) {
        if (frame.type === 'auth') {
          const providedKey = frame.deviceKey;
          const deviceKeyHash = config.deviceKeyHash;
          const devMode = config.devMode === '1' || config.devMode === true;
          let isValid = false;

          if (deviceKeyHash) {
            const hash = crypto.createHash('sha256').update(providedKey || '').digest('hex');
            if (hash === deviceKeyHash) {
              isValid = true;
            }
          } else if (devMode || config.devDeviceKey) {
            const devKey = config.devDeviceKey || 'dev-secret-key';
            if (providedKey === devKey) {
              isValid = true;
            }
          } else {
            isValid = true;
          }

          if (isValid) {
            authenticated = true;
            if (authTimeout) {
              clearTimeout(authTimeout);
              authTimeout = null;
            }
            if (this.activeConn && this.activeConn !== conn) {
              try {
                this.activeConn.send({ type: 'bye', v: 1, reason: 'replaced by new connection' });
                this.activeConn.close('replaced');
              } catch {}
            }
            this.activeConn = conn;
            this.activeSessionId = sessionId;

            const welcomeFrame: Frame = {
              type: 'welcome',
              v: 1,
              session: sessionId,
              heartbeatMs: 25000,
              relayVersion: '1.0.0',
            };
            conn.send(welcomeFrame);
            return;
          } else {
            if (authTimeout) clearTimeout(authTimeout);
            try {
              conn.send({ type: 'error', v: 1, id: 'auth-fail', code: 'not_allowed', message: 'Unauthorized device key' });
              conn.close('unauthorized');
            } catch {}
            return;
          }
        } else {
          if (authTimeout) clearTimeout(authTimeout);
          try {
            conn.send({ type: 'error', v: 1, id: 'auth-required', code: 'not_allowed', message: 'Authentication required before any operations' });
            conn.close('auth_required');
          } catch {}
          return;
        }
      }

      this.handleIncomingFrame(frame);
    });

    conn.onClose(() => {
      if (authTimeout) clearTimeout(authTimeout);
      if (this.activeConn === conn) {
        this.activeConn = null;
        this.activeSessionId = null;
        this.activeDevice = null;
        for (const [id, pending] of this.pendingCalls.entries()) {
          clearTimeout(pending.timer);
          pending.resolve({
            type: 'error',
            v: 1,
            id,
            code: 'offline',
            message: 'Workspace offline. Open VS Code and reconnect.',
          });
        }
        this.pendingCalls.clear();
      }
    });
  }

  private handleIncomingFrame(frame: Frame) {
    switch (frame.type) {
      case 'hello': {
        this.activeDevice = frame.device;
        if (frame.tools && Array.isArray(frame.tools)) {
          this.cachedToolsList = frame.tools;
        }
        break;
      }
      case 'result': {
        const pending = this.pendingCalls.get(frame.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(frame.id);
          pending.resolve(frame);
        }
        break;
      }
      case 'chunk': {
        const pending = this.pendingCalls.get(frame.id);
        if (pending) {
          pending.chunks.set(frame.seq, frame.data);
          pending.totalChunks = frame.total;
          if (pending.chunks.size === frame.total) {
            clearTimeout(pending.timer);
            this.pendingCalls.delete(frame.id);
            let assembled = '';
            for (let i = 1; i <= frame.total; i++) {
              assembled += pending.chunks.get(i) || '';
            }
            try {
              const parsedData = JSON.parse(assembled);
              pending.resolve({
                type: 'result',
                v: 1,
                id: frame.id,
                ok: true,
                data: parsedData,
              });
            } catch {
              pending.resolve({
                type: 'result',
                v: 1,
                id: frame.id,
                ok: true,
                data: assembled,
              });
            }
          }
        }
        break;
      }
      case 'error': {
        const pending = this.pendingCalls.get(frame.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(frame.id);
          pending.resolve(frame);
        }
        break;
      }
      case 'ping': {
        if (this.activeConn) {
          this.activeConn.send({ type: 'pong', v: 1, t: frame.t });
        }
        break;
      }
      default:
        break;
    }
  }

  public async forward(call: CallFrame): Promise<ResultFrame | ErrorFrame> {
    if (!this.isOnline() || !this.activeConn) {
      return {
        type: 'error',
        v: 1,
        id: call.id,
        code: 'offline',
        message: 'Workspace offline. Open VS Code on laptop-1 and try again.',
      };
    }

    return new Promise<ResultFrame | ErrorFrame>((resolve, reject) => {
      const deadline = call.deadlineMs || 20000;
      const timer = setTimeout(() => {
        this.pendingCalls.delete(call.id);
        if (this.activeConn) {
          try {
            this.activeConn.send({ type: 'cancel', v: 1, id: call.id });
          } catch {}
        }
        resolve({
          type: 'error',
          v: 1,
          id: call.id,
          code: 'timeout',
          message: 'Tool call timed out',
        });
      }, deadline);

      this.pendingCalls.set(call.id, {
        resolve,
        reject,
        timer,
        chunks: new Map(),
      });

      try {
        this.activeConn!.send(call);
      } catch (err: any) {
        clearTimeout(timer);
        this.pendingCalls.delete(call.id);
        resolve({
          type: 'error',
          v: 1,
          id: call.id,
          code: 'internal',
          message: err?.message || 'Failed to send call frame',
        });
      }
    });
  }
}
