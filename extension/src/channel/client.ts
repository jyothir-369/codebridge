import * as vscode from 'vscode';
import { decodeFrame, encodeFrame, Frame, CallFrame } from '@codebridge/shared';
import { ToolRegistry } from '../tools/registry.js';
import { createWebSocketClient, WebSocketClientAdapter } from './websocket-client.js';
import { getEnabledProjects } from '../workspace/projects.js';

export type ConnectionStatus = 'connected' | 'connecting' | 'authenticating' | 'offline' | 'paused';

export class CodeBridgeClient {
  private ws: WebSocketClientAdapter | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private authTimeoutTimer: NodeJS.Timeout | null = null;
  private status: ConnectionStatus = 'offline';
  private statusListeners: Array<(status: ConnectionStatus) => void> = [];
  private isPaused = false;
  private manuallyDisconnected = false;
  private userDisconnected = false;
  private generation = 0;
  private sessionId: string | null = null;
  private lastMessageTime = Date.now();
  private pendingDeviceKey: string | undefined;
  /** Dedicated envelope-signing key, when configured separately from the device key. */
  private pendingEnvelopeSigningKey: string | undefined;
  /** Workspace IDs frozen at first successful bind; a reconnect must not silently rebind to another workspace. */
  private boundWorkspaceIds: string[] | null = null;
  /** Explicitly selected workspace for this window (Phase 1: single explicit selection). */
  private selectedWorkspaceId: string | null = null;

  constructor(private registry: ToolRegistry, private secretStorage?: vscode.SecretStorage) {}

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  public onStatusChange(listener: (status: ConnectionStatus) => void) {
    this.statusListeners.push(listener);
    listener(this.status);
  }

  private setStatus(newStatus: ConnectionStatus) {
    this.status = newStatus;
    for (const l of this.statusListeners) {
      l(newStatus);
    }
  }

  public async connect() {
    if (this.isPaused) {
      this.setStatus('paused');
      return;
    }

    const gen = ++this.generation;
    const isCurrent = () => gen === this.generation;

    this.cleanupConnection();

    this.manuallyDisconnected = false;
    this.setStatus('connecting');

    const config = vscode.workspace.getConfiguration('codebridge');
    const relayUrl = config.get<string>('relayUrl') || 'ws://127.0.0.1:8787/connect';

    let deviceKey = config.get<string>('deviceKey') || '';
    let envelopeSigningKey = '';
    if (this.secretStorage) {
      try {
        const stored = await this.secretStorage.get('codebridge.deviceKey');
        if (stored) {
          deviceKey = stored;
        }
        // Optional dedicated envelope-signing key (pairing flow). Falls back to
        // the paired device key for single-secret deployments.
        const storedSigning = await this.secretStorage.get('codebridge.envelopeSigningKey');
        if (storedSigning) {
          envelopeSigningKey = storedSigning;
        }
      } catch {}
    }

    if (!isCurrent()) return;

    // Device key is sent in an auth frame after the WebSocket opens, not in the URL,
    // so it never appears in relay/proxy logs.
    this.pendingDeviceKey = deviceKey || undefined;
    this.pendingEnvelopeSigningKey = envelopeSigningKey || undefined;

    try {
      const ws = createWebSocketClient(relayUrl);
      this.ws = ws;

      ws.onOpen(() => {
        if (!isCurrent()) return;
        this.reconnectAttempt = 0;
        this.setStatus('authenticating');
        this.lastMessageTime = Date.now();

        this.authTimeoutTimer = setTimeout(() => {
          if (!isCurrent()) return;
          console.error('CodeBridge: Authentication timeout waiting for welcome');
          this.cleanupConnection();
          this.scheduleReconnect();
        }, 5000);

        if (this.pendingDeviceKey) {
          const authFrame: Frame = { type: 'auth', v: 1, deviceKey: this.pendingDeviceKey };
          ws.send(encodeFrame(authFrame));
        }
        this.sendHello();
      });

      this.ws.onMessage((raw: string) => {
        if (!isCurrent()) return;
        this.lastMessageTime = Date.now();
        const decoded = decodeFrame(raw);
        if (decoded.ok) {
          this.handleFrame(decoded.frame);
        } else {
          console.error('CodeBridge client received invalid frame:', decoded.message);
        }
      });

      this.ws.onClose(() => {
        if (!isCurrent()) return;
        this.cleanupConnection();
        this.scheduleReconnect();
      });

      this.ws.onError((err) => {
        if (!isCurrent()) return;
        console.error('CodeBridge connection error:', err);
        this.cleanupConnection();
        this.scheduleReconnect();
      });
    } catch (err) {
      console.error('Failed to create WebSocket client:', err);
      this.setStatus('offline');
      this.scheduleReconnect();
    }
  }

  /**
   * Reconnect this window's own session (used by window-focus resume). This no longer
   * selects a workspace: the workspace identity is fixed by this window's canonical
   * roots and must not change across reconnects.
   */
  public claim() {
    if (this.isPaused || this.userDisconnected) return;
    if (this.status === 'connected' || this.status === 'connecting') return;
    void this.connect();
  }

  /**
   * Explicitly select which of this window's authorized workspaces AI clients may address.
   * Selection is explicit and scoped to this authenticated window session; it can only
   * choose among workspaces granted by the relay's signed authorization envelope.
   * The selection is immutable for the life of the window session once made.
   */
  public selectWorkspace(workspaceId: string): void {
    if (!this.boundWorkspaceIds || !this.boundWorkspaceIds.includes(workspaceId)) {
      throw new Error(`not_allowed: Workspace ${workspaceId} is not bound to this session`);
    }
    if (this.selectedWorkspaceId && this.selectedWorkspaceId !== workspaceId) {
      throw new Error(`not_allowed: Workspace selection is immutable for this session`);
    }
    this.selectedWorkspaceId = workspaceId;
    if (this.sessionId) {
      this.registry.bindWorkspace(this.sessionId, workspaceId);
    }
  }

  public getSelectedWorkspaceId(): string | null {
    return this.selectedWorkspaceId;
  }

  public getBoundWorkspaceIds(): string[] {
    return this.boundWorkspaceIds ? [...this.boundWorkspaceIds] : [];
  }

  public disconnect(byUser = false) {
    this.userDisconnected = byUser;
    this.manuallyDisconnected = true;
    this.generation++;
    if (this.sessionId) {
      this.registry.invalidateSession(this.sessionId);
      this.sessionId = null;
    }
    this.cleanupConnection();
    this.setStatus('offline');
  }

  public pause() {
    this.isPaused = true;
    this.disconnect();
    this.setStatus('paused');
  }

  public resume() {
    this.isPaused = false;
    this.userDisconnected = false;
    void this.connect();
  }

  private cleanupConnection() {
    if (this.authTimeoutTimer) {
      clearTimeout(this.authTimeoutTimer);
      this.authTimeoutTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  private sendHello() {
    if (!this.ws) return;
    const enabledProjects = getEnabledProjects();
    const projects = enabledProjects.map(p => ({
      id: p.id,
      name: p.name,
      rootPath: p.rootPath,
    }));

    const tools = this.registry.listDefinitions();

    const helloFrame: Frame = {
      type: 'hello',
      v: 1,
      device: 'laptop-1',
      extVersion: '1.0.0',
      projects,
      tools,
    };

    try {
      this.ws.send(encodeFrame(helloFrame));
    } catch (err) {
      console.error('Failed to send hello frame:', err);
    }
  }

  private startHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.lastMessageTime = Date.now();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.status !== 'connected') return;

      const now = Date.now();
      if (now - this.lastMessageTime > 75000) {
        console.warn('CodeBridge: No message/pong received for 75s, reconnecting...');
        this.cleanupConnection();
        this.scheduleReconnect();
        return;
      }

      try {
        const pingText = JSON.stringify({ type: 'ping', v: 1, t: now });
        this.ws.send(pingText);
      } catch {}
    }, 25000);
  }

  private scheduleReconnect() {
    if (this.isPaused || this.status === 'paused') return;
    if (this.manuallyDisconnected) return;
    if (this.reconnectTimer) return;

    this.setStatus('offline');

    // Backoff: 1, 2, 4, 8, 16, 30 s cap with +/- 20% jitter
    const delays = [1000, 2000, 4000, 8000, 16000, 30000];
    const baseDelay = delays[Math.min(this.reconnectAttempt, delays.length - 1)] || 30000;
    this.reconnectAttempt++;

    const jitter = baseDelay * (0.8 + Math.random() * 0.4);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, jitter);
  }

  private handleFrame(frame: Frame) {
    if (this.status === 'authenticating') {
      if (frame.type === 'welcome') {
        if (typeof frame.session !== 'string' || !frame.session) {
          this.disconnect();
          return;
        }
        if (this.authTimeoutTimer) {
          clearTimeout(this.authTimeoutTimer);
          this.authTimeoutTimer = null;
        }
        this.sessionId = frame.session;
        this.setStatus('connected');
        const authEnvelope = (frame as any).authEnvelope;
        if (!authEnvelope) {
          this.disconnect();
          return;
        }
        if (!this.pendingDeviceKey) {
          // No configured credential to verify the envelope with: fail closed.
          this.disconnect();
          return;
        }
        const grantedIds = Array.isArray(frame.projects)
          ? frame.projects.map((p: any) => String(p?.id || '')).filter(Boolean).sort()
          : [];
        if (this.boundWorkspaceIds) {
          const same = this.boundWorkspaceIds.length === grantedIds.length &&
            this.boundWorkspaceIds.every((id, i) => id === grantedIds[i]);
          if (!same) {
            // Never silently rebind an existing AI-client session to a different workspace.
            this.disconnect();
            return;
          }
        } else {
          this.boundWorkspaceIds = grantedIds;
        }
        if (this.selectedWorkspaceId && !grantedIds.includes(this.selectedWorkspaceId)) {
          this.disconnect();
          return;
        }
        try {
          // Pass the full key ring: the relay signs with the dedicated envelope
          // key when configured, otherwise with the shared device key. The
          // envelope's `kid` selects the exact key without exposing it.
          this.registry.bindSession(this.sessionId, authEnvelope, {
            envelopeSigningKey: this.pendingEnvelopeSigningKey,
            deviceKey: this.pendingDeviceKey,
          });
        } catch {
          this.disconnect();
          return;
        }
        this.startHeartbeat();
        return;
      } else if (frame.type === 'error' || frame.type === 'bye') {
        this.disconnect();
        return;
      } else {
        return;
      }
    }

    if (this.status !== 'connected') {
      return;
    }

    switch (frame.type) {
      case 'call': {
        void this.executeToolCall(frame);
        break;
      }
      case 'cancel': {
        break;
      }
      case 'pong': {
        break;
      }
      case 'bye': {
        this.disconnect();
        break;
      }
      default:
        break;
    }
  }

  private async executeToolCall(call: CallFrame) {
    if (!this.ws) return;
    try {
      if (!this.sessionId || this.status !== 'connected') {
        throw new Error('not_allowed: Session is not authenticated or connected');
      }
      // Server-authoritative workspace for this call: must be inside the bound set.
      // A call naming a workspace outside this window's binding is refused.
      if (call.workspaceId) {
        if (!this.boundWorkspaceIds || !this.boundWorkspaceIds.includes(call.workspaceId)) {
          throw new Error(`not_allowed: Workspace ${call.workspaceId} is not bound to this session`);
        }
        if (this.selectedWorkspaceId && this.selectedWorkspaceId !== call.workspaceId) {
          throw new Error('not_allowed: Workspace request conflicts with the workspace bound to this session');
        }
        // Bind immutably on first use so the rest of the request lifecycle agrees.
        this.registry.bindWorkspace(this.sessionId, call.workspaceId);
      } else if (this.selectedWorkspaceId) {
        this.registry.bindWorkspace(this.sessionId, this.selectedWorkspaceId);
      }
      // Derive execution identity exclusively from trusted authenticated session state (this.sessionId), ignoring call.client
      const resultData = await this.registry.execute(call.tool, call.args, this.sessionId);
      const resJson = JSON.stringify(resultData);
      if (resJson.length > 262144) {
        const chunkSize = 200000;
        const total = Math.ceil(resJson.length / chunkSize);
        for (let i = 1; i <= total; i++) {
          const chunkData = resJson.substring((i - 1) * chunkSize, i * chunkSize);
          const chunkFrame: Frame = {
            type: 'chunk',
            v: 1,
            id: call.id,
            seq: i,
            total,
            data: chunkData,
          };
          this.ws.send(encodeFrame(chunkFrame));
        }
      } else {
        const resultFrame: Frame = {
          type: 'result',
          v: 1,
          id: call.id,
          ok: true,
          data: resultData,
        };
        this.ws.send(encodeFrame(resultFrame));
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const errFrame: Frame = {
        type: 'error',
        v: 1,
        id: call.id,
        code: msg.includes('unknown_tool') ? 'unknown_tool' : 'internal',
        message: msg,
      };
      try {
        this.ws.send(encodeFrame(errFrame));
      } catch {}
    }
  }
}
