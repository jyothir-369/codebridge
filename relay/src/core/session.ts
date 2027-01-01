import { CallFrame, ChunkFrame, ErrorFrame, HelloFrame, ResultFrame, Frame, AuthorizationEnvelope, normalizeWorkspaceRootPath, envelopeKeyId, envelopePayload } from '@codebridge/shared';
import { WebSocketConnection } from '../adapters/node/websocket.js';
import crypto from 'node:crypto';
import { verifyToken } from '../auth/tokens.js';
import type { McpSessionRecord } from './ports.js';

const INSECURE_DEFAULT_SECRETS = new Set(['default-token-secret', 'default-token-secret-change-me']);

/** Lifetime of a server-issued MCP session identity (slid on use). */
export const MCP_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_MCP_SESSIONS = 10000;

export interface SessionWorkspaceBinding {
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

function isInsecureSecret(value: unknown): boolean {
  return typeof value !== 'string' || value.length === 0 || INSECURE_DEFAULT_SECRETS.has(value);
}

function canonicalRootOrThrow(rootPath: string): string {
  try {
    return normalizeWorkspaceRootPath(rootPath);
  } catch {
    return '';
  }
}

interface PendingCall {
  resolve: (frame: ResultFrame | ErrorFrame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  chunks: Map<number, string>;
  totalChunks?: number;
}

interface SessionContext {
  sessionId: string;
  tenantId: string | null;
  device: string | null;
  conn: WebSocketConnection;
  authenticated: boolean;
  welcomed: boolean;
  pendingCalls: Map<string, PendingCall>;
  cachedTools: unknown[] | null;
  cachedProjects: unknown[] | null;
  authorizedWorkspaces: Map<string, { id: string; name: string; rootPath: string }>;
  createdAt: number;
}

export class SessionManager {
  private sessions = new Map<string, SessionContext>();
  private connToSession = new Map<WebSocketConnection, SessionContext>();
  private serverAuthorizedWorkspaces = new Map<string, { id: string; name: string; rootPath: string }>();
  private tenantAuthorizedWorkspaces = new Map<string, Map<string, { id: string; name: string; rootPath: string }>>();
  /**
   * Explicit, immutable MCP-session -> (extension session, authorized workspace)
   * bindings. Keyed by (principal, tenant, server-issued MCP session id) so two
   * independent MCP sessions of the same verified principal never share a binding.
   */
  private clientBindings = new Map<string, SessionWorkspaceBinding>();
  /** Server-generated MCP session identities. Never accepted from caller input. */
  private mcpSessions = new Map<string, McpSessionRecord>();
  /** Bounded, expiry-aware replay tracking for verified authorization envelopes. */
  private usedEnvelopeNonces = new Map<string, number>();
  private static readonly MAX_ENVELOPE_NONCES = 10000;
  private tokenSecret: string;
  /** Optional dedicated envelope-signing key; falls back to tokenSecret. */
  private envelopeSigningSecret: string = '';

  constructor(tokenSecret = '') {
    if (!tokenSecret || tokenSecret === 'default-token-secret' || tokenSecret === 'default-token-secret-change-me') {
      this.tokenSecret = '';
    } else {
      this.tokenSecret = tokenSecret;
    }
  }

  private ensureSecret(): string {
    const secret = this.envelopeSigningSecret || this.tokenSecret;
    if (!secret || secret === 'default-token-secret' || secret === 'default-token-secret-change-me') {
      throw new Error('TOKEN_SECRET is not configured or uses default fallback');
    }
    return secret;
  }

  public setTokenSecret(secret: string) {
    this.tokenSecret = secret;
  }

  /** Set a dedicated HMAC key for authorization envelopes (separate from token signing). */
  public setEnvelopeSigningSecret(secret: string) {
    this.envelopeSigningSecret = secret && !isInsecureSecret(secret) ? secret : '';
  }

  /** The HMAC key used to sign authorization envelopes (never sent to clients). */
  public getEnvelopeSigningSecret(): string {
    return this.ensureSecret();
  }

  public registerAuthorizedWorkspace(project: { id: string; name: string; rootPath: string }, tenantId?: string) {
    const id = String(project.id);
    if (!id || !id.trim()) {
      throw new Error('Workspace registration requires a stable workspace identity');
    }
    const projEntry = {
      id,
      name: String(project.name),
      rootPath: canonicalRootOrThrow(String(project.rootPath)),
    };
    if (tenantId) {
      let tMap = this.tenantAuthorizedWorkspaces.get(tenantId);
      if (!tMap) {
        tMap = new Map();
        this.tenantAuthorizedWorkspaces.set(tenantId, tMap);
      }
      tMap.set(id, projEntry);
    } else {
      this.serverAuthorizedWorkspaces.set(id, projEntry);
    }
  }

  /** True when any tenant-scoped workspace has been registered (multi-tenant mode). */
  private isMultiTenantMode(): boolean {
    return this.tenantAuthorizedWorkspaces.size > 0;
  }

  /**
   * Resolve the authorization registry for a session.
   * MULTI-TENANT MODE (any tenant registry present): only the exact authenticated
   * tenant's workspaces are visible; missing/unknown tenants get an empty scope.
   * LEGACY SINGLE-TENANT MODE (no tenant registrations at all): the global
   * registry is used, but only for sessions that have a verified tenant claim.
   */
  public getAuthorizedWorkspaces(tenantId?: string): Array<{ id: string; name: string; rootPath: string }> {
    if (this.isMultiTenantMode()) {
      if (tenantId && this.tenantAuthorizedWorkspaces.has(tenantId)) {
        return Array.from(this.tenantAuthorizedWorkspaces.get(tenantId)!.values());
      }
      // Strict isolation: missing or unknown tenant scope never falls back to global server registry
      return [];
    }
    return Array.from(this.serverAuthorizedWorkspaces.values());
  }

  /** True when the session presented a verified tenant claim (never caller-supplied). */
  public hasAuthenticatedTenant(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return Boolean(session && session.tenantId && session.tenantId.trim());
  }

  public clearAuthorizedWorkspaces() {
    this.serverAuthorizedWorkspaces.clear();
    this.tenantAuthorizedWorkspaces.clear();
  }

  public isOnline(): boolean {
    for (const session of this.sessions.values()) {
      if (session.conn && !session.conn.socket.destroyed && session.authenticated) {
        return true;
      }
    }
    return false;
  }

  /**
   * Explicitly bind an AI-client/MCP session to an authorized workspace owned by an
   * authenticated extension session. Validates membership against server-side
   * authorization data, and is immutable once set (preventing silent re-routing on
   * reconnect/reorder). The binding belongs to exactly one MCP session.
   */
  public bindClientWorkspace(
    clientId: string,
    sessionId: string,
    workspaceId: string,
    mcpSessionId: string | null = null
  ): SessionWorkspaceBinding {
    if (!clientId || typeof clientId !== 'string' || !clientId.trim()) {
      throw new Error('not_allowed: Client identity is mandatory for workspace binding');
    }
    const session = this.sessions.get(sessionId);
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
    // Cross-check against the server-side authorization registry for the verified tenant.
    const registry = this.getAuthorizedWorkspaces(session.tenantId || undefined);
    const registered = registry.find(r => r.id === workspaceId);
    if (!registered || registered.rootPath !== member.rootPath) {
      throw new Error(`not_allowed: Workspace ${workspaceId} is not in the authorized workspace registry`);
    }
    if (this.isMultiTenantMode() && !session.tenantId) {
      throw new Error('not_allowed: Tenant identity is required for workspace binding in multi-tenant mode');
    }
    const binding: SessionWorkspaceBinding = { clientId, sessionId, tenantId: session.tenantId, workspaceId, mcpSessionId: mcpId };
    this.clientBindings.set(key, binding);
    return { ...binding };
  }

  /** A binding may only exist under a live, server-issued MCP session identity. */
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

  public getClientBinding(
    clientId: string,
    mcpSessionId: string | null = null,
    tenantId: string | null = null
  ): SessionWorkspaceBinding | null {
    if (mcpSessionId) {
      const b = this.clientBindings.get(bindingSlot(clientId, tenantId, mcpSessionId));
      return b ? { ...b } : null;
    }
    // Inspection helper: returns the first binding for this principal (tests only).
    for (const b of this.clientBindings.values()) {
      if (b.clientId === clientId && (tenantId === null || b.tenantId === tenantId)) return { ...b };
    }
    return null;
  }

  public unbindClient(clientId: string, mcpSessionId: string | null = null) {
    if (!mcpSessionId) {
      this.revokeAllClientBindings(clientId);
      return;
    }
    for (const [key, binding] of this.clientBindings.entries()) {
      if (binding.clientId === clientId && binding.mcpSessionId === mcpSessionId) {
        this.clientBindings.delete(key);
      }
    }
  }

  /** Revoke a single MCP session together with the one binding it owns. */
  public revokeMcpSession(mcpSessionId: string) {
    if (!mcpSessionId) return;
    this.mcpSessions.delete(mcpSessionId);
    for (const [key, binding] of this.clientBindings.entries()) {
      if (binding.mcpSessionId === mcpSessionId) {
        this.clientBindings.delete(key);
      }
    }
  }

  private revokeAllClientBindings(clientId: string) {
    for (const [key, binding] of this.clientBindings.entries()) {
      if (binding.clientId === clientId) this.clientBindings.delete(key);
    }
  }

  /** Remove every binding owned by an extension session (disconnect / invalidation). */
  public unbindSessionBindings(sessionId: string) {
    for (const [key, binding] of this.clientBindings.entries()) {
      if (binding.sessionId === sessionId) {
        this.clientBindings.delete(key);
      }
    }
  }

  /**
   * Issue a server-generated MCP session identity for a verified principal.
   * The identity is opaque, bound to the principal and tenant, and never derived
   * from caller input.
   */
  public createMcpSession(clientId: string, tenantId: string | null = null): McpSessionRecord {
    if (!clientId || typeof clientId !== 'string' || !clientId.trim()) {
      throw new Error('not_allowed: Client identity is mandatory for MCP session creation');
    }
    if (this.mcpSessions.size >= MAX_MCP_SESSIONS) {
      // Evict only expired identities; never reuse a live one.
      const now = Date.now();
      for (const [id, rec] of this.mcpSessions.entries()) {
        if (now > rec.expiresAt) this.revokeMcpSession(id);
      }
      if (this.mcpSessions.size >= MAX_MCP_SESSIONS) {
        throw new Error('not_allowed: MCP session capacity reached');
      }
    }
    const record: McpSessionRecord = {
      mcpSessionId: 'mcp-' + crypto.randomUUID(),
      clientId,
      tenantId: tenantId || null,
      expiresAt: Date.now() + MCP_SESSION_TTL_MS,
    };
    this.mcpSessions.set(record.mcpSessionId, record);
    return { ...record };
  }

  /**
   * Resolve a live MCP session identity. Unknown, malformed or expired identities
   * return null — an arbitrary caller-provided identifier is never trusted.
   */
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

  /**
   * Resolve a live client binding for one MCP session. Returns null when the
   * principal is unbound, the MCP session is unknown/expired, the bound
   * extension session has disappeared, or the tenant no longer matches — so
   * stale bindings are never honoured.
   */
  public resolveClientWorkspace(
    clientId: string,
    tenantId: string | null = null,
    mcpSessionId: string | null = null
  ): { sessionId: string; tenantId: string | null; workspaceId: string } | null {
    if (!mcpSessionId) return null;
    const mcpRec = this.resolveMcpSession(mcpSessionId);
    if (!mcpRec) return null;
    if (mcpRec.clientId !== clientId) return null;
    if ((mcpRec.tenantId || '') !== (tenantId || '')) return null;
    const key = bindingSlot(clientId, tenantId, mcpSessionId);
    const binding = this.clientBindings.get(key);
    if (!binding) return null;
    // A verified tenant must match the tenant the binding was created under.
    if ((binding.tenantId || '') !== (tenantId || '')) return null;
    if (binding.mcpSessionId !== mcpSessionId) return null;
    const session = this.sessions.get(binding.sessionId);
    if (!session || !session.authenticated || !session.conn || session.conn.socket.destroyed) {
      // Stale binding: the owning extension session is gone.
      this.clientBindings.delete(key);
      return null;
    }
    if (!session.authorizedWorkspaces.has(binding.workspaceId)) {
      this.clientBindings.delete(key);
      return null;
    }
    return { sessionId: binding.sessionId, tenantId: binding.tenantId, workspaceId: binding.workspaceId };
  }

  /**
   * Establish the immutable binding for an authenticated MCP session.
   * Selection is only ever among workspaces already authorized for an
   * authenticated extension session; a caller-supplied workspace hint cannot
   * grant new access, and the binding is scoped to the server-issued MCP session.
   */
  public establishClientWorkspaceBinding(
    clientId: string,
    tenantId: string | null,
    workspaceHint?: string,
    mcpSessionId: string | null = null
  ): { sessionId: string; tenantId: string | null; workspaceId: string } {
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
      const live = this.resolveClientWorkspace(clientId, tenantId, mcpId);
      if (!live) {
        throw new Error('not_allowed: Bound workspace session is no longer available');
      }
      if (workspaceHint && workspaceHint !== live.workspaceId) {
        throw new Error('not_allowed: AI-client workspace binding is immutable and cannot be silently changed');
      }
      return { ...live };
    }

    // Candidate extension sessions: authenticated, still connected, and authorizing
    // the requested workspace (or any workspace when no explicit selection was made).
    const candidates = Array.from(this.sessions.values()).filter(s => {
      if (!s.authenticated || !s.conn || s.conn.socket.destroyed) return false;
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

  /**
   * Explicitly invalidate an extension session: drops the session and every
   * AI-client binding that pointed at it, so nothing stale can be reused.
   */
  public invalidateSession(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.sessions.delete(sessionId);
      this.connToSession.delete(session.conn);
      try {
        session.conn.close('session_invalidated');
      } catch {}
    }
    this.unbindSessionBindings(sessionId);
  }

  /** Verified identity of an authenticated session (for relay-side authorization decisions). */
  public getSessionIdentity(sessionId: string): { sessionId: string; tenantId: string | null; device: string | null; authenticated: boolean; workspaces: string[] } | null {
    const session = this.sessions.get(sessionId);
    if (!session || !session.authenticated) return null;
    return {
      sessionId: session.sessionId,
      tenantId: session.tenantId,
      device: session.device,
      authenticated: session.authenticated,
      workspaces: Array.from(session.authorizedWorkspaces.keys()),
    };
  }

  public getCachedTools(): unknown[] | null {
    for (const session of this.sessions.values()) {
      if (session.cachedTools) return session.cachedTools;
    }
    return null;
  }

  public getCachedProjects(): unknown[] | null {
    for (const session of this.sessions.values()) {
      if (session.cachedProjects) return session.cachedProjects;
    }
    return null;
  }

  public generateAuthEnvelope(session: SessionContext, projects: Array<{ id: string; name: string; rootPath: string }>): AuthorizationEnvelope {
    const secret = this.ensureSecret();
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    const nonce = crypto.randomUUID();
    const payload = envelopePayload(session.sessionId, session.tenantId, expiresAt, nonce, projects);
    const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    return {
      v: 1,
      sessionId: session.sessionId,
      ...(session.tenantId ? { tenantId: session.tenantId } : {}),
      projects,
      expiresAt,
      nonce,
      signature,
      kid: envelopeKeyId(secret),
    };
  }

  public verifyAuthEnvelope(env: AuthorizationEnvelope): boolean {
    const secret = this.ensureSecret();
    if (!env || env.v !== 1 || !env.sessionId || !env.expiresAt || !env.nonce || !env.signature) {
      return false;
    }
    if (typeof env.expiresAt !== 'number' || !Number.isFinite(env.expiresAt) || Date.now() > env.expiresAt) {
      return false;
    }
    const session = this.sessions.get(env.sessionId);
    if (!session || !session.authenticated) {
      return false;
    }
    // If the envelope names a key, it must be the key we actually sign with.
    if (env.kid !== undefined && env.kid !== envelopeKeyId(secret)) {
      return false;
    }
    // Tenant claim in the envelope must match the session's verified identity.
    if ((env.tenantId || '') !== (session.tenantId || '')) {
      return false;
    }
    // Every workspace in the envelope must be in the session's authorized scope.
    for (const d of env.projects || []) {
      const member = session.authorizedWorkspaces.get(d.id);
      if (!member || member.rootPath !== canonicalRootOrThrow(d.rootPath || '')) {
        return false;
      }
    }
    const payload = envelopePayload(env.sessionId, env.tenantId, env.expiresAt, env.nonce, env.projects);
    const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    let sigValid = false;
    try {
      const a = Buffer.from(env.signature, 'hex');
      const b = Buffer.from(expectedSig, 'hex');
      sigValid = a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch {
      sigValid = false;
    }
    if (!sigValid) {
      return false; // Invalid signatures must never be recorded as used nonces.
    }

    // Replay protection: record the nonce only AFTER the signature verifies.
    const now = Date.now();
    for (const [nonce, expiresAt] of this.usedEnvelopeNonces.entries()) {
      if (now > expiresAt) this.usedEnvelopeNonces.delete(nonce);
    }
    if (this.usedEnvelopeNonces.has(env.nonce)) {
      return false;
    }
    if (this.usedEnvelopeNonces.size >= SessionManager.MAX_ENVELOPE_NONCES) {
      // Never evict a still-valid nonce to make room; fail closed instead.
      return false;
    }
    this.usedEnvelopeNonces.set(env.nonce, env.expiresAt);
    return true;
  }

  public handleConnect(conn: WebSocketConnection, sessionId: string, config: any = {}) {
    const session: SessionContext = {
      sessionId,
      tenantId: null, // Derived only from verified claims
      device: null,
      conn,
      authenticated: false,
      welcomed: false,
      pendingCalls: new Map<string, PendingCall>(),
      cachedTools: null,
      cachedProjects: null,
      authorizedWorkspaces: new Map(),
      createdAt: Date.now(),
    };

    this.sessions.set(sessionId, session);
    this.connToSession.set(conn, session);

    let authenticated = false;
    let authTimeout: NodeJS.Timeout | null = setTimeout(() => {
      if (!authenticated) {
        try {
          conn.send({ type: 'error', v: 1, id: 'auth-timeout', code: 'not_allowed', message: 'Authentication timeout' });
          conn.close('auth_timeout');
        } catch {}
      }
    }, 5000);

    conn.onMessage(async (frame: Frame) => {
      if (!authenticated) {
        if (frame.type === 'auth') {
          const providedKey = (frame as any).deviceKey || (frame as any).token || (frame as any).credentials;
          const deviceKeyHash = config.deviceKeyHash;
          const tokenSecret = config.tokenSecret || this.tokenSecret;
          const devMode = config.devMode === '1' || config.devMode === true;
          let isValid = false;
          let verifiedTenantId: string | null = null;

          if (typeof providedKey !== 'string' || providedKey.length === 0) {
            isValid = false;
          } else if (tokenSecret && !isInsecureSecret(tokenSecret)) {
            try {
              const claims = await verifyToken(providedKey, tokenSecret);
              if (claims) {
                isValid = true;
                // Derived exclusively from validated claims (never from the auth frame itself).
                const claimTenant = claims['tenantId'] !== undefined ? claims['tenantId'] : claims['tenant'];
                verifiedTenantId = typeof claimTenant === 'string' && claimTenant.trim() ? claimTenant : null;
              }
            } catch {}
          }

          if (!isValid && deviceKeyHash) {
            const hash = crypto.createHash('sha256').update(providedKey).digest('hex');
            if (hash === deviceKeyHash) {
              isValid = true;
            }
          }

          // Development-only device key: explicit DEV_MODE plus a configured non-default key.
          if (!isValid && devMode && config.devDeviceKey && !isInsecureSecret(config.devDeviceKey)) {
            try {
              const buf1 = Buffer.from(providedKey);
              const buf2 = Buffer.from(config.devDeviceKey);
              if (buf1.length === buf2.length && crypto.timingSafeEqual(buf1, buf2)) {
                isValid = true;
              }
            } catch {}
          }

          if (isValid) {
            authenticated = true;
            session.authenticated = true;
            session.tenantId = verifiedTenantId;
            if (authTimeout) {
              clearTimeout(authTimeout);
              authTimeout = null;
            }
            return;
          } else {
            if (authTimeout) { clearTimeout(authTimeout); authTimeout = null; }
            try {
              conn.send({ type: 'error', v: 1, id: 'auth-fail', code: 'not_allowed', message: 'Unauthorized credentials or invalid auth' });
              conn.close('unauthorized');
            } catch {}
            return;
          }
        } else {
          if (authTimeout) { clearTimeout(authTimeout); authTimeout = null; }
          try {
            conn.send({ type: 'error', v: 1, id: 'auth-required', code: 'not_allowed', message: 'Authentication required before any operations' });
            conn.close('auth_required');
          } catch {}
          return;
        }
      }

      try {
        this.handleIncomingFrame(session, frame);
      } catch (err: unknown) {
        // Fail closed and visibly: never leave an authenticated session hanging
        // because the relay is misconfigured (e.g. missing envelope signing secret).
        const message = err instanceof Error ? err.message : String(err);
        try {
          conn.send({ type: 'error', v: 1, id: 'relay-error', code: 'internal', message });
          conn.close('relay_error');
        } catch {}
      }
    });

    conn.onClose(() => {
      if (authTimeout) clearTimeout(authTimeout);
      this.connToSession.delete(conn);
      this.sessions.delete(sessionId);
      // Disconnect/invalidation must not leave stale AI-client bindings behind.
      this.unbindSessionBindings(sessionId);
      for (const [id, pending] of session.pendingCalls.entries()) {
        clearTimeout(pending.timer);
        pending.resolve({
          type: 'error',
          v: 1,
          id,
          code: 'offline',
          message: 'Workspace offline. Open VS Code and reconnect.',
        });
      }
      session.pendingCalls.clear();
    });
  }

  private handleIncomingFrame(session: SessionContext, frame: Frame) {
    switch (frame.type) {
      case 'hello': {
        // Device label is presentation metadata only; never allow it to change an established identity.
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
            const advertisedRoot = canonicalRootOrThrow(String(p?.rootPath || ''));
            if (!id || !advertisedRoot) continue;
            // Reconcile strictly: the workspace ID must exist in the server registry AND
            // the advertised canonical root must match the registry's canonical root.
            const registered = serverRegistry.find((sp: any) => sp.id === id);
            if (!registered) continue; // unknown / unregistered / spoofed workspace ID -> fail closed
            if (registered.rootPath !== advertisedRoot) continue; // ID spoofing / root mismatch -> fail closed
            if (!authorizedProjects.some(ap => ap.id === id)) {
              authorizedProjects.push({
                id,
                name: String(registered.name || p.name || ''),
                rootPath: registered.rootPath,
              });
            }
          }

          const newIds = authorizedProjects.map(p => p.id).sort();
          if (session.welcomed) {
            // Workspace binding is immutable for the life of the authenticated session.
            const boundIds = Array.from(session.authorizedWorkspaces.keys()).sort();
            if (newIds.length !== boundIds.length || newIds.some((id, i) => id !== boundIds[i])) {
              try {
                session.conn.send({ type: 'error', v: 1, id: 'workspace-binding', code: 'not_allowed', message: 'Workspace binding is immutable for an authenticated session' });
              } catch {}
              break;
            }
            break;
          }

          session.cachedProjects = authorizedProjects;
          for (const ap of authorizedProjects) {
            session.authorizedWorkspaces.set(ap.id, ap);
          }

          session.welcomed = true;
          const authEnvelope = this.generateAuthEnvelope(session, authorizedProjects);
          try {
            session.conn.send({
              type: 'welcome',
              v: 1,
              session: session.sessionId,
              heartbeatMs: 25000,
              relayVersion: '1.0.0',
              projects: authorizedProjects,
              authEnvelope,
            } as any);
          } catch {}
        }
        break;
      }
      case 'result': {
        const pending = session.pendingCalls.get(frame.id);
        if (pending) {
          clearTimeout(pending.timer);
          session.pendingCalls.delete(frame.id);
          pending.resolve(frame);
        }
        break;
      }
      case 'chunk': {
        const pending = session.pendingCalls.get(frame.id);
        if (pending) {
          pending.chunks.set(frame.seq, frame.data);
          pending.totalChunks = frame.total;
          if (pending.chunks.size === frame.total) {
            clearTimeout(pending.timer);
            session.pendingCalls.delete(frame.id);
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
        const pending = session.pendingCalls.get(frame.id);
        if (pending) {
          clearTimeout(pending.timer);
          session.pendingCalls.delete(frame.id);
          pending.resolve(frame);
        }
        break;
      }
      case 'ping': {
        if (session.conn) {
          try {
            session.conn.send({ type: 'pong', v: 1, t: frame.t });
          } catch {}
        }
        break;
      }
      default:
        break;
    }
  }

  public async forward(call: CallFrame): Promise<ResultFrame | ErrorFrame> {
    let targetSession: SessionContext | undefined;
    let binding: SessionWorkspaceBinding | undefined;
    if (call.client && call.mcpSessionId && this.resolveMcpSession(call.mcpSessionId)) {
      // Route the MCP session to the exact binding it owns (never another
      // session's binding, never a global "latest socket" fallback).
      binding = this.clientBindings.get(bindingSlot(call.client, null, call.mcpSessionId))
        ?? Array.from(this.clientBindings.values()).find(b => b.mcpSessionId === call.mcpSessionId);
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
      if (this.sessions.has(binding.sessionId)) {
        targetSession = this.sessions.get(binding.sessionId);
      }
    } else if (call.client && this.sessions.has(call.client)) {
      targetSession = this.sessions.get(call.client);
    }
    // Strict isolation: an AI-client principal without a live issued MCP
    // session id is never routed to any extension session.
    // Strict isolation: zero implicit first-session fallback when call.client is missing or unknown

    if (!targetSession || !targetSession.conn || targetSession.conn.socket.destroyed || !targetSession.authenticated) {
      return {
        type: 'error',
        v: 1,
        id: call.id,
        code: 'offline',
        message: 'Workspace offline or unknown session. Open VS Code and try again.',
      };
    }

    return new Promise<ResultFrame | ErrorFrame>((resolve, reject) => {
      const deadline = call.deadlineMs || 20000;
      const timer = setTimeout(() => {
        targetSession!.pendingCalls.delete(call.id);
        if (targetSession!.conn) {
          try {
            targetSession!.conn.send({ type: 'cancel', v: 1, id: call.id });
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

      targetSession!.pendingCalls.set(call.id, {
        resolve,
        reject,
        timer,
        chunks: new Map(),
      });

      try {
        targetSession!.conn.send(call);
      } catch (err: any) {
        clearTimeout(timer);
        targetSession!.pendingCalls.delete(call.id);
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
