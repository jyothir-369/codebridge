let DurableObjectBase: any = class {
  constructor(protected ctx: any, protected env: any) {}
};

import { Ports, ToolDef, AuditEntry, KeyValue, RelayConfig, McpSessionRecord } from '../../core/ports.js';
import { DEFAULT_TOOLS } from '../../core/mcp.js';
import { CallFrame, ResultFrame, ErrorFrame, AuthorizationEnvelope, normalizeWorkspaceRootPath, envelopeKeyId, envelopePayload } from '@codebridge/shared';
import { handle } from '../../core/router.js';
import crypto from 'node:crypto';
import { verifyToken } from '../../auth/tokens.js';

const INSECURE_TOKEN_SECRETS = new Set(['default-token-secret', 'default-token-secret-change-me']);

/** Lifetime of a server-issued MCP session identity (same contract as Node). */
const CF_MCP_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const CF_MAX_MCP_SESSIONS = 10000;

interface CfWorkspaceBinding {
  clientId: string;
  sessionId: string;
  tenantId: string | null;
  workspaceId: string;
  mcpSessionId: string;
}

/** A binding slot is unique per (verified principal, tenant, MCP session). */
function bindingSlot(clientId: string, tenantId: string | null | undefined, mcpSessionId: string | null | undefined): string {
  return JSON.stringify([clientId, tenantId || '', mcpSessionId || '']);
}

function canonicalRootOrEmpty(rootPath: string): string {
  try {
    return normalizeWorkspaceRootPath(rootPath);
  } catch {
    return '';
  }
}

/** Constant-time string equality for non-secret identifiers / keys. */
function timingSafeStringEqual(a: string, b: string): boolean {
  try {
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

declare global {
  class WebSocketRequestResponsePair {
    constructor(request: string, response: string);
  }
}

if (typeof (globalThis as any).WebSocketPair === 'undefined') {
  (globalThis as any).WebSocketPair = class {
    constructor() {
      return [ { send: () => {} }, { send: () => {} } ];
    }
  };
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

interface CloudflareSessionContext {
  sessionId: string;
  tenantId: string | null;
  device: string | null;
  ws: WebSocket;
  authenticated: boolean;
  welcomed: boolean;
  timer: any;
  pendingCalls: Map<string, { resolve: (res: ResultFrame | ErrorFrame) => void; reject: (err: unknown) => void; timer: any }>;
  cachedTools: ToolDef[] | null;
  cachedProjects: Array<{ id: string; name: string; rootPath: string }> | null;
  authorizedWorkspaces: Map<string, { id: string; name: string; rootPath: string }>;
  createdAt: number;
}

export class SessionObject extends DurableObjectBase implements Ports {
  config: RelayConfig = {
    allowedRedirectHosts: ['localhost', '127.0.0.1'],
  };
  store: KeyValue;
  private sessions = new Map<WebSocket, CloudflareSessionContext>();
  private sessionIds = new Map<string, CloudflareSessionContext>();

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
    `);
    this.store = new DurableKeyValue(ctx.storage.sql);

    if (env['DEV_MODE'] === '1' || env['DEV_MODE'] === 'true') {
      this.config.devMode = '1';
      // Development credentials must be configured explicitly; never fall back to defaults.
      if (env['DEV_DEVICE_KEY'] && typeof env['DEV_DEVICE_KEY'] === 'string') {
        this.config.devDeviceKey = env['DEV_DEVICE_KEY'];
      }
    }
    if (env['DEVICE_KEY_HASH'] && typeof env['DEVICE_KEY_HASH'] === 'string') {
      this.config.deviceKeyHash = env['DEVICE_KEY_HASH'];
    }
    if (env['DEV_DEVICE_KEY'] && typeof env['DEV_DEVICE_KEY'] === 'string') {
      this.config.devDeviceKey = env['DEV_DEVICE_KEY'];
    }
    if (env['TOKEN_SECRET'] && typeof env['TOKEN_SECRET'] === 'string') {
      if (!INSECURE_TOKEN_SECRETS.has(env['TOKEN_SECRET'])) {
        this.config.tokenSecret = env['TOKEN_SECRET'];
      }
    }
    if (env['ENVELOPE_SIGNING_SECRET'] && typeof env['ENVELOPE_SIGNING_SECRET'] === 'string') {
      if (!INSECURE_TOKEN_SECRETS.has(env['ENVELOPE_SIGNING_SECRET'])) {
        this.config.envelopeSigningSecret = env['ENVELOPE_SIGNING_SECRET'];
      }
    }
    if (env['OWNER_PASS_HASH'] && typeof env['OWNER_PASS_HASH'] === 'string') {
      this.config.ownerPassHash = env['OWNER_PASS_HASH'];
    }
    if (env['ALLOWED_REDIRECT_HOSTS'] && typeof env['ALLOWED_REDIRECT_HOSTS'] === 'string') {
      this.config.allowedRedirectHosts = (env['ALLOWED_REDIRECT_HOSTS'] as string).split(',');
    }
  }

  isOnline(): boolean {
    for (const session of this.sessions.values()) {
      if (session.authenticated && session.ws) {
        return true;
      }
    }
    return false;
  }

  public resolveClientWorkspace(clientId: string, tenantId: string | null = null, mcpSessionId: string | null = null) {
    return this.resolveClientWorkspaceBinding(clientId, tenantId, mcpSessionId);
  }

  private resolveClientWorkspaceBinding(clientId: string, tenantId: string | null = null, mcpSessionId: string | null = null) {
    if (!mcpSessionId) return null;
    const mcpRec = this.resolveMcpSession(mcpSessionId);
    if (!mcpRec) return null;
    if (mcpRec.clientId !== clientId) return null;
    if ((mcpRec.tenantId || '') !== (tenantId || '')) return null;
    const key = bindingSlot(clientId, tenantId, mcpSessionId);
    const binding = this.clientBindings.get(key);
    if (!binding) return null;
    if ((binding.tenantId || '') !== (tenantId || '')) return null;
    if (binding.mcpSessionId !== mcpSessionId) return null;
    const session = this.sessionIds.get(binding.sessionId);
    if (!session || !session.authenticated || !session.ws) {
      this.clientBindings.delete(key);
      return null;
    }
    if (!session.authorizedWorkspaces.has(binding.workspaceId)) {
      this.clientBindings.delete(key);
      return null;
    }
    return { sessionId: binding.sessionId, tenantId: binding.tenantId, workspaceId: binding.workspaceId };
  }

  public establishClientWorkspaceBinding(
    clientId: string,
    tenantId: string | null,
    workspaceHint?: string,
    mcpSessionId: string | null = null
  ) {
    if (!clientId || typeof clientId !== 'string' || !clientId.trim()) {
      throw new Error('not_allowed: Client identity is mandatory for workspace binding');
    }
    const mcpId = this.requireMcpSessionId(mcpSessionId);
    const mcpRec = this.mcpSessions.get(mcpId)!;
    if (mcpRec.clientId !== clientId || (mcpRec.tenantId || '') !== (tenantId || '')) {
      throw new Error('not_allowed: MCP session identity does not belong to this principal');
    }
    const key = bindingSlot(clientId, tenantId, mcpId);
    const existing = this.clientBindings.get(key);
    if (existing) {
      if ((existing.tenantId || '') !== (tenantId || '')) {
        throw new Error('not_allowed: AI-client binding belongs to a different tenant');
      }
      const live = this.resolveClientWorkspaceBinding(clientId, tenantId, mcpId);
      if (!live) {
        throw new Error('not_allowed: Bound workspace session is no longer available');
      }
      if (workspaceHint && workspaceHint !== live.workspaceId) {
        throw new Error('not_allowed: AI-client workspace binding is immutable and cannot be silently changed');
      }
      return { ...live };
    }

    const candidates = Array.from(this.sessionIds.values()).filter(s => {
      if (!s.authenticated || !s.ws) return false;
      if ((s.tenantId || '') !== (tenantId || '')) return false;
      if (workspaceHint) return s.authorizedWorkspaces.has(workspaceHint);
      return s.authorizedWorkspaces.size > 0;
    });

    if (candidates.length === 0) {
      throw new Error(
        workspaceHint
          ? `not_allowed: Workspace ${workspaceHint} is not authorized for any authenticated extension session`
          : 'not_allowed: No authenticated extension session with authorized workspaces is available'
      );
    }
    if (candidates.length > 1) {
      throw new Error('not_allowed: Workspace selection is ambiguous across multiple authenticated extension sessions');
    }

    const session = candidates[0]!;
    let workspaceId = workspaceHint;
    if (!workspaceId) {
      const ids = Array.from(session.authorizedWorkspaces.keys());
      if (ids.length !== 1) {
        throw new Error('not_allowed: Multiple authorized workspaces require an explicit workspace selection');
      }
      workspaceId = ids[0]!;
    }
    return this.bindClientWorkspace(clientId, session.sessionId, workspaceId, mcpId);
  }

  public registerAuthorizedWorkspace(project: { id: string; name: string; rootPath: string }, tenantId?: string) {
    const id = String(project.id || '');
    if (!id.trim()) {
      throw new Error('Workspace registration requires a stable workspace identity');
    }
    const entry = {
      id,
      name: String(project.name),
      rootPath: canonicalRootOrEmpty(String(project.rootPath)),
    };
    const key = tenantId ? `tenant_workspaces:${tenantId}` : 'server_authorized_workspaces';
    let current: Array<{ id: string; name: string; rootPath: string }> = [];
    try {
      const raw = this.store.get(key);
      if (raw && typeof raw === 'string') current = JSON.parse(raw);
    } catch {
      current = [];
    }
    const existingIdx = current.findIndex(p => p.id === id);
    if (existingIdx === -1) {
      current.push(entry);
    } else {
      current[existingIdx] = entry;
    }
    this.store.set(key, JSON.stringify(current));
    if (tenantId) {
      this.store.set('has_tenant_workspaces', 'true');
    }
  }

  public getAuthorizedWorkspaces(tenantId?: string): Array<{ id: string; name: string; rootPath: string }> {
    try {
      const hasAnyTenants = this.store.get('has_tenant_workspaces');
      if (hasAnyTenants) {
        if (tenantId) {
          const val = this.store.get(`tenant_workspaces:${tenantId}`);
          if (val && typeof val === 'string') {
            return JSON.parse(val);
          }
        }
        return []; // Strict multi-tenant isolation: fail closed when tenant scope is missing, unknown, or absent
      }
      const val = this.store.get('server_authorized_workspaces');
      if (val && typeof val === 'string') {
        return JSON.parse(val);
      }
    } catch {}
    return [];
  }

  public clearAuthorizedWorkspaces(tenantId?: string) {
    if (tenantId) {
      this.store.delete(`tenant_workspaces:${tenantId}`);
      // Recompute the multi-tenant mode marker so no stale tenant mapping remains.
      this.store.delete('has_tenant_workspaces');
      for (const key of this.listStoreKeys()) {
        if (key.startsWith('tenant_workspaces:')) {
          this.store.set('has_tenant_workspaces', 'true');
          break;
        }
      }
      return;
    }
    this.store.delete('server_authorized_workspaces');
    this.store.delete('has_tenant_workspaces');
    for (const key of this.listStoreKeys()) {
      if (key.startsWith('tenant_workspaces:')) {
        this.store.delete(key);
      }
    }
  }

  private listStoreKeys(): string[] {
    try {
      const rows = this.ctx.storage.sql.exec('SELECT key FROM kv').toArray() as Array<{ key: string }>;
      return rows.map(r => r.key);
    } catch {
      return [];
    }
  }

  cachedTools(): ToolDef[] | null {
    for (const session of this.sessions.values()) {
      if (session.cachedTools) return session.cachedTools;
    }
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

  /** The HMAC key used to sign authorization envelopes (never sent to clients). */
  public getEnvelopeSigningSecret(): string {
    const secret = this.config.envelopeSigningSecret || this.config.tokenSecret;
    if (!secret || secret === 'default-token-secret' || secret === 'default-token-secret-change-me') {
      throw new Error('TOKEN_SECRET is not configured or uses default fallback');
    }
    return secret;
  }

  public generateAuthEnvelope(session: CloudflareSessionContext, projects: Array<{ id: string; name: string; rootPath: string }>): AuthorizationEnvelope {
    const tokenSecret = this.config.envelopeSigningSecret || this.config.tokenSecret;
    if (!tokenSecret || tokenSecret === 'default-token-secret' || tokenSecret === 'default-token-secret-change-me') {
      throw new Error('TOKEN_SECRET is not configured or uses default fallback');
    }
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    const nonce = crypto.randomUUID();
    const payload = envelopePayload(session.sessionId, session.tenantId, expiresAt, nonce, projects);
    const signature = crypto.createHmac('sha256', tokenSecret).update(payload).digest('hex');
    return {
      v: 1,
      sessionId: session.sessionId,
      ...(session.tenantId ? { tenantId: session.tenantId } : {}),
      projects,
      expiresAt,
      nonce,
      signature,
      // Non-secret key id: lets the extension pick the exact verification key.
      kid: envelopeKeyId(tokenSecret),
    };
  }

  private clientBindings = new Map<string, CfWorkspaceBinding>();
  private mcpSessions = new Map<string, McpSessionRecord>();

  /** Issue a server-generated MCP session identity for a verified principal. */
  public createMcpSession(clientId: string, tenantId: string | null = null): McpSessionRecord {
    if (!clientId || typeof clientId !== 'string' || !clientId.trim()) {
      throw new Error('not_allowed: Client identity is mandatory for MCP session creation');
    }
    if (this.mcpSessions.size >= CF_MAX_MCP_SESSIONS) {
      const now = Date.now();
      for (const [id, rec] of this.mcpSessions.entries()) {
        if (now > rec.expiresAt) this.revokeMcpSession(id);
      }
      if (this.mcpSessions.size >= CF_MAX_MCP_SESSIONS) {
        throw new Error('not_allowed: MCP session capacity reached');
      }
    }
    const record: McpSessionRecord = {
      mcpSessionId: 'mcp-' + crypto.randomUUID(),
      clientId,
      tenantId: tenantId || null,
      expiresAt: Date.now() + CF_MCP_SESSION_TTL_MS,
    };
    this.mcpSessions.set(record.mcpSessionId, record);
    return { ...record };
  }

  public resolveMcpSession(mcpSessionId: string | null | undefined): McpSessionRecord | null {
    if (typeof mcpSessionId !== 'string') return null;
    const rec = this.mcpSessions.get(mcpSessionId);
    if (!rec) return null;
    if (rec.expiresAt <= Date.now()) {
      this.revokeMcpSession(rec.mcpSessionId);
      return null;
    }
    return { ...rec };
  }

  /** Revoke one MCP session together with the one binding it owns. */
  public revokeMcpSession(mcpSessionId: string) {
    if (!mcpSessionId) return;
    this.mcpSessions.delete(mcpSessionId);
    for (const [key, binding] of this.clientBindings.entries()) {
      if (binding.mcpSessionId === mcpSessionId) this.clientBindings.delete(key);
    }
  }

  private requireMcpSessionId(mcpSessionId: string | null | undefined): string {
    if (!mcpSessionId || typeof mcpSessionId !== 'string' || !mcpSessionId.trim()) {
      throw new Error('not_allowed: A server-issued MCP session identity is required for workspace binding');
    }
    const rec = this.resolveMcpSession(mcpSessionId);
    if (!rec) {
      throw new Error('not_allowed: MCP session identity is unknown, expired or revoked (initialize again)');
    }
    return rec.mcpSessionId;
  }

  /**
   * Explicit, immutable MCP-session -> (extension session, authorized workspace)
   * binding. Validated against the tenant-scoped server authorization registry.
   */
  public bindClientWorkspace(
    clientId: string,
    sessionId: string,
    workspaceId: string,
    mcpSessionId: string | null = null
  ): { sessionId: string; tenantId: string | null; workspaceId: string } {
    if (!clientId || typeof clientId !== 'string' || !clientId.trim()) {
      throw new Error('not_allowed: Client identity is mandatory for workspace binding');
    }
    const session = this.sessionIds.get(sessionId);
    if (!session || !session.authenticated) {
      throw new Error('not_allowed: Target extension session is not authenticated');
    }
    const mcpId = this.requireMcpSessionId(mcpSessionId);
    const key = bindingSlot(clientId, session.tenantId, mcpId);
    const existing = this.clientBindings.get(key);
    if (existing) {
      if (existing.sessionId !== sessionId || existing.workspaceId !== workspaceId) {
        throw new Error('not_allowed: AI-client workspace binding is immutable and cannot be silently changed');
      }
      return { ...existing };
    }
    const member = session.authorizedWorkspaces.get(workspaceId);
    if (!member) {
      throw new Error(`not_allowed: Workspace ${workspaceId} is not authorized for session ${sessionId}`);
    }
    const registry = this.getAuthorizedWorkspaces(session.tenantId || undefined);
    const registered = registry.find(r => r.id === workspaceId);
    if (!registered || registered.rootPath !== member.rootPath) {
      throw new Error(`not_allowed: Workspace ${workspaceId} is not in the authorized workspace registry`);
    }
    const binding: CfWorkspaceBinding = { clientId, sessionId, tenantId: session.tenantId, workspaceId, mcpSessionId: mcpId };
    this.clientBindings.set(key, binding);
    return { ...binding };
  }

  public getClientBinding(
    clientId: string,
    mcpSessionId: string | null = null,
    tenantId: string | null = null
  ): { sessionId: string; tenantId: string | null; workspaceId: string } | null {
    if (mcpSessionId) {
      const b = this.clientBindings.get(bindingSlot(clientId, tenantId, mcpSessionId));
      return b ? { ...b } : null;
    }
    for (const b of this.clientBindings.values()) {
      if (b.clientId === clientId && (tenantId === null || b.tenantId === tenantId)) return { ...b };
    }
    return null;
  }

  public unbindClient(clientId: string, mcpSessionId: string | null = null) {
    for (const [key, binding] of this.clientBindings.entries()) {
      if (binding.clientId !== clientId) continue;
      if (mcpSessionId && binding.mcpSessionId !== mcpSessionId) continue;
      this.clientBindings.delete(key);
    }
  }

  public unbindSessionBindings(sessionId: string) {
    for (const [key, binding] of this.clientBindings.entries()) {
      if (binding.sessionId === sessionId) {
        this.clientBindings.delete(key);
      }
    }
  }

  async forward(call: CallFrame): Promise<ResultFrame | ErrorFrame> {
    let targetSession: CloudflareSessionContext | undefined;
    if (call.client && call.mcpSessionId && this.resolveMcpSession(call.mcpSessionId)) {
      // Route the MCP session to the exact binding it owns (never another
      // session's binding, never a global "latest socket" fallback).
      const binding = Array.from(this.clientBindings.values()).find(
        b => b.clientId === call.client && b.mcpSessionId === call.mcpSessionId
      );
      // A call may only be forwarded with the workspaceId of its own live binding.
      if (!binding || !call.workspaceId || binding.workspaceId !== call.workspaceId) {
        return {
          type: 'error',
          v: 1,
          id: call.id,
          code: 'not_allowed',
          message: 'not_allowed: Call has no live server-authoritative workspace binding',
        };
      }
      if (this.sessionIds.has(binding.sessionId)) {
        targetSession = this.sessionIds.get(binding.sessionId);
      }
    } else if (call.client && this.sessionIds.has(call.client)) {
      targetSession = this.sessionIds.get(call.client);
    }
    // Strict isolation: an AI-client principal without a live issued MCP
    // session id is never routed to any extension session.

    if (!targetSession || !targetSession.authenticated || !targetSession.ws) {
      return {
        type: 'error',
        v: 1,
        id: call.id,
        code: 'offline',
        message: 'CodeBridge relay is offline or unknown session (VS Code extension not connected)',
      };
    }

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        targetSession!.pendingCalls.delete(call.id);
        resolve({
          type: 'error',
          v: 1,
          id: call.id,
          code: 'timeout',
          message: 'Tool call timed out waiting for laptop response',
        });
      }, 30000);

      targetSession!.pendingCalls.set(call.id, { resolve, reject: () => {}, timer: timeout });

      try {
        targetSession!.ws.send(JSON.stringify(call));
      } catch (err) {
        clearTimeout(timeout);
        targetSession!.pendingCalls.delete(call.id);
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

  /**
   * Registers a connection whose credentials were verified in `fetch`.
   * `verified` must be produced by actual credential/token validation — there is
   * no API for callers to create an authenticated session by passing a boolean or
   * arbitrary tenant identity.
   */
  private registerVerifiedSession(serverWs: WebSocket, sessionId: string, verified: { tenantId: string | null }) {
    const session: CloudflareSessionContext = {
      sessionId,
      tenantId: verified.tenantId,
      device: null,
      ws: serverWs,
      authenticated: true,
      welcomed: false,
      timer: null,
      pendingCalls: new Map(),
      cachedTools: null,
      cachedProjects: null,
      authorizedWorkspaces: new Map(),
      createdAt: Date.now(),
    };
    this.sessions.set(serverWs, session);
    this.sessionIds.set(sessionId, session);
  }

  /**
   * Registers a connection that must still complete first-message device-key
   * authentication. Only used when device-key authentication is configured and no
   * credential was presented at upgrade time (the extension sends its key in an
   * `auth` frame so it never appears in relay/proxy logs).
   */
  private registerPendingSession(serverWs: WebSocket, sessionId: string) {
    const authTimeout = setTimeout(() => {
      const session = this.sessions.get(serverWs);
      if (session && !session.authenticated) {
        try {
          serverWs.send(JSON.stringify({ type: 'error', v: 1, id: 'auth-timeout', code: 'not_allowed', message: 'Authentication timeout' }));
          serverWs.close(4001, 'auth_timeout');
        } catch {}
        this.sessions.delete(serverWs);
        this.sessionIds.delete(sessionId);
      }
    }, 5000);

    const session: CloudflareSessionContext = {
      sessionId,
      tenantId: null,
      device: null,
      ws: serverWs,
      authenticated: false,
      welcomed: false,
      timer: authTimeout,
      pendingCalls: new Map(),
      cachedTools: null,
      cachedProjects: null,
      authorizedWorkspaces: new Map(),
      createdAt: Date.now(),
    };
    this.sessions.set(serverWs, session);
    this.sessionIds.set(sessionId, session);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/connect') {
      const upgrade = request.headers.get('Upgrade') || request.headers.get('upgrade');
      if (upgrade !== 'websocket' && upgrade !== 'WebSocket') {
        return new Response('Expected Upgrade: websocket', { status: 426 });
      }

      const tenantHeaderOrParam = request.headers.get('X-Tenant-Id') || url.searchParams.get('tenantId') || undefined;
      const providedKey = url.searchParams.get('deviceKey') || request.headers.get('Authorization')?.replace('Bearer ', '');
      const deviceKeyHash = this.config.deviceKeyHash;
      const tokenSecret = this.config.tokenSecret;
      const devMode = this.config.devMode === '1' || this.config.devMode === true;
      if (!deviceKeyHash && !tokenSecret && !devMode) {
        return new Response('503 Not configured: missing DEVICE_KEY_HASH or TOKEN_SECRET', { status: 503 });
      }
      if (devMode && !deviceKeyHash && !tokenSecret && !this.config.devDeviceKey) {
        return new Response('503 Not configured: DEV_MODE requires an explicit DEV_DEVICE_KEY', { status: 503 });
      }

      let preAuthenticated = false;
      let derivedTenantId: string | undefined = undefined;

      if (providedKey) {
        let claims: Record<string, unknown> | null = null;
        if (tokenSecret) {
          try {
            claims = await verifyToken(providedKey, tokenSecret);
          } catch {}
        }

        if (claims) {
          preAuthenticated = true;
          // Derive tenant identity exclusively from validated, explicitly defined authentication claims (tenantId or tenant). Strictly reject ambiguous sub fallback.
          const claimTenant = claims['tenantId'] !== undefined ? claims['tenantId'] : claims['tenant'];
          derivedTenantId = typeof claimTenant === 'string' && claimTenant.trim() ? claimTenant : undefined;
        } else {
          let isValid = false;
          if (deviceKeyHash) {
            const hash = crypto.createHash('sha256').update(providedKey).digest('hex');
            if (timingSafeStringEqual(hash, deviceKeyHash)) isValid = true;
          } else if (devMode && this.config.devDeviceKey) {
            if (timingSafeStringEqual(providedKey, this.config.devDeviceKey)) isValid = true;
          }
          if (isValid) {
            preAuthenticated = true;
          }
        }
      }

      // An explicitly presented but invalid credential must fail closed immediately.
      if (providedKey && !preAuthenticated) {
        return new Response('Unauthorized', { status: 401 });
      }

      // No upgrade-time credential is allowed only when first-message device-key
      // authentication is configured. In that case the connection stays pending.
      const canAuthViaMessage = Boolean(deviceKeyHash) || (devMode && Boolean(this.config.devDeviceKey));
      if (!preAuthenticated && !canAuthViaMessage) {
        return new Response('Unauthorized', { status: 401 });
      }

      let finalTenantId = derivedTenantId || null;
      if (tenantHeaderOrParam) {
        if (derivedTenantId) {
          if (!timingSafeStringEqual(tenantHeaderOrParam, derivedTenantId)) {
            return new Response('Unauthorized: tenant mismatch', { status: 401 });
          }
        } else {
          return new Response('Unauthorized: missing verified tenant claim for tenant override', { status: 401 });
        }
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      this.ctx.acceptWebSocket(server);

      const sessionId = this.randomId('s-');
      if (preAuthenticated) {
        this.registerVerifiedSession(server, sessionId, { tenantId: finalTenantId });
      } else {
        this.registerPendingSession(server, sessionId);
      }

      try {
        return new Response(null, {
          status: 101,
          // @ts-expect-error webSocket response init property for Cloudflare Workers
          webSocket: client,
        });
      } catch {
        return new Response('Switching Protocols', { status: 200, headers: { 'Upgrade': 'websocket' } });
      }
    }

    return await handle(request, this);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      const session = this.sessions.get(ws);
      if (!session) return;

      if (!session.authenticated) {
        try {
          const frame = JSON.parse(text);
          if (frame.type === 'auth' && typeof frame.deviceKey === 'string' && frame.deviceKey.length > 0) {
            const providedKey = frame.deviceKey as string;
            const deviceKeyHash = this.config.deviceKeyHash;
            const devMode = this.config.devMode === '1' || this.config.devMode === true;
            let isValid = false;

            if (deviceKeyHash) {
              const hash = crypto.createHash('sha256').update(providedKey).digest('hex');
              if (timingSafeStringEqual(hash, deviceKeyHash)) isValid = true;
            } else if (devMode && this.config.devDeviceKey) {
              // Development-only key; must be explicitly configured (never a default).
              if (timingSafeStringEqual(providedKey, this.config.devDeviceKey)) isValid = true;
            } else {
              isValid = false;
            }

            if (isValid) {
              session.authenticated = true;
              if (session.timer) {
                clearTimeout(session.timer);
                session.timer = null;
              }
              return;
            }
          }
        } catch {}

        if (session.timer) clearTimeout(session.timer);
        try {
          ws.send(JSON.stringify({ type: 'error', v: 1, id: 'auth-fail', code: 'not_allowed', message: 'Unauthorized or missing auth frame' }));
          ws.close(4001, 'unauthorized');
        } catch {}
        this.sessions.delete(ws);
        this.sessionIds.delete(session.sessionId);
        return;
      }

      const frame = JSON.parse(text);

      if (frame.type === 'ping') {
        if (typeof frame.t === 'number') {
          ws.send(JSON.stringify({ type: 'pong', v: 1, t: frame.t }));
        }
      } else if (frame.type === 'result' || frame.type === 'error') {
        const pending = session.pendingCalls.get(frame.id);
        if (pending) {
          clearTimeout(pending.timer);
          session.pendingCalls.delete(frame.id);
          pending.resolve(frame);
        }
      } else if (frame.type === 'hello') {
        if (!session.device && typeof frame.device === 'string' && frame.device.trim()) {
          session.device = frame.device;
        }
        if (frame.tools && Array.isArray(frame.tools)) {
          session.cachedTools = frame.tools;
        }
        if (frame.projects && Array.isArray(frame.projects)) {
          const serverRegistry = this.getAuthorizedWorkspaces(session.tenantId || undefined);
          const authorizedProjects: Array<{ id: string; name: string; rootPath: string }> = [];
          for (const p of frame.projects as any[]) {
            const id = String(p?.id || '');
            const advertisedRoot = canonicalRootOrEmpty(String(p?.rootPath || ''));
            if (!id || !advertisedRoot) continue;
            const registered = serverRegistry.find((sp: any) => sp.id === id);
            if (!registered) continue; // unknown / unregistered workspace -> fail closed
            if (registered.rootPath !== advertisedRoot) continue; // spoofed ID / root mismatch -> fail closed
            if (!authorizedProjects.some(ap => ap.id === id)) {
              authorizedProjects.push({ id, name: String(registered.name || p.name || ''), rootPath: registered.rootPath });
            }
          }

          if (session.welcomed) {
            const boundIds = Array.from(session.authorizedWorkspaces.keys()).sort();
            const newIds = authorizedProjects.map(p => p.id).sort();
            if (newIds.length !== boundIds.length || newIds.some((id, i) => id !== boundIds[i])) {
              try {
                ws.send(JSON.stringify({ type: 'error', v: 1, id: 'workspace-binding', code: 'not_allowed', message: 'Workspace binding is immutable for an authenticated session' }));
              } catch {}
            }
            return;
          }

          session.cachedProjects = authorizedProjects;
          for (const ap of authorizedProjects) {
            session.authorizedWorkspaces.set(ap.id, ap);
          }

          session.welcomed = true;
          const authEnvelope = this.generateAuthEnvelope(session, authorizedProjects);
          try {
            ws.send(JSON.stringify({
              type: 'welcome',
              v: 1,
              session: session.sessionId,
              heartbeatMs: 25000,
              relayVersion: '1.0.0',
              projects: authorizedProjects,
              authEnvelope,
            }));
          } catch {}
        }
      }
    } catch (err) {
      console.error('Error handling webSocketMessage:', err);
    }
  }

  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    const session = this.sessions.get(ws);
    if (session) {
      if (session.timer) clearTimeout(session.timer);
      this.sessions.delete(ws);
      this.sessionIds.delete(session.sessionId);
      // Disconnect must not leave stale AI-client bindings behind.
      this.unbindSessionBindings(session.sessionId);

      for (const [id, pending] of session.pendingCalls.entries()) {
        clearTimeout(pending.timer);
        pending.resolve({
          type: 'error',
          v: 1,
          id,
          code: 'offline',
          message: 'WebSocket disconnected while waiting for response',
        });
      }
      session.pendingCalls.clear();
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await this.webSocketClose(ws, 1006, String(error), false);
  }
}
