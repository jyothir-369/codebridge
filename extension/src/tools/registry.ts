import * as vscode from 'vscode';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { TOOL_RESPONSE_MAX } from '@codebridge/shared';
import { getEnabledProjects, getCanonicalWorkspaceRoot, ProjectInfo } from '../workspace/projects.js';
import { readProjectFile } from '../workspace/reader.js';
import { searchCode } from '../workspace/search.js';
import { getGitHistory } from '../workspace/git.js';
import { getDiagnostics } from '../workspace/diagnostics.js';
import { readPage, decodeCursor } from '../context/paging.js';
import { enforceBudget } from '../context/budget.js';
import { prepareTaskContext } from '../context/task-prep.js';
import { logAudit } from '../workspace/audit.js';
import { Indexer } from '../index/indexer.js';
import { buildRepoMap } from '../map/repo-map.js';
import { findSymbol } from '../index/symbol-finder.js';
import { buildDependencyGraph } from '../index/dependency-graph.js';
import { loadMemoryNotes, appendMemoryNote, searchMemoryNotes, getLatestBrief, compactMemory, getMemoryCorruptionWarnings } from '../memory/memory.js';
import { changesSince, loadSnapshot, saveSnapshot, createCheckpoint } from '../memory/snapshot.js';
import { generateProgressReport } from '../memory/milestones.js';
import { savePlan } from '../memory/planner.js';
import { runWorkflow, loadExecutionRuns } from '../execution/engine.js';
import {
  requiresApproval,
  isDeniedByDefault,
  createApprovalRequest,
  createApprovalRequestWithId,
  checkApprovalStatus,
  loadPendingApprovals,
  resolveApprovalRequest,
  loadAuditLogs,
  logAuditEntry,
  logAuditEntryPersistent,
  redactedInText,
  getAuditCorruptionWarnings,
} from './approval.js';
import { validateToolResult } from './quality.js';

export interface ToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
  annotations?: {
    readOnlyHint?: boolean;
  };
  handler: (args: Record<string, unknown>, client?: string) => Promise<unknown> | unknown;
}

import { envelopeKeyId, envelopePayload, resolveSigningKeys, isInsecureSigningSecret } from '@codebridge/shared';

function sanitizeObject(val: unknown, ancestors = new Set<unknown>()): unknown {
  if (val === undefined || typeof val === 'function' || typeof val === 'symbol') {
    return undefined;
  }
  if (typeof val === 'bigint') {
    return val.toString();
  }
  if (val === null || typeof val !== 'object') {
    return val;
  }
  if (ancestors.has(val)) {
    return '[Circular]';
  }

  // Safely invoke toJSON before serialization if present
  try {
    if (typeof (val as any).toJSON === 'function') {
      const jsonRes = (val as any).toJSON();
      if (jsonRes !== val) {
        ancestors.add(val);
        try {
          return sanitizeObject(jsonRes, ancestors);
        } finally {
          ancestors.delete(val);
        }
      }
    }
  } catch (err) {
    if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
      throw err;
    }
    return '[Non-serializable Object]';
  }

  ancestors.add(val);
  try {
    if (Array.isArray(val)) {
      return val.map((item, index) => {
        try {
          return sanitizeObject(item, ancestors);
        } catch (err) {
          if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
            throw err;
          }
          return '[Non-serializable Element]';
        }
      });
    }

    const result: Record<string, unknown> = {};
    const keys = [...Object.keys(val), ...Object.getOwnPropertySymbols(val)];
    for (const k of keys) {
      const keyStr = String(k);
      try {
        const v = (val as any)[keyStr];
        const sanitized = sanitizeObject(v, ancestors);
        if (sanitized !== undefined) {
          result[keyStr] = sanitized;
        }
      } catch (err) {
        if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
          throw err;
        }
        result[keyStr] = '[Non-serializable Property]';
      }
    }
    return result;
  } finally {
    ancestors.delete(val);
  }
}

export function makeBoundedFallback(
  rawStr: string,
  maxBytesOverride?: number,
  onBranchHit?: (branch: 'while-loop' | 'tiny-fallback' | 'final-fallback' | 'minimal-fallback') => void
): { content: Array<{ type: string; text: string; truncated: boolean }> } {
  const effectiveMax = maxBytesOverride !== undefined && typeof maxBytesOverride === 'number' && Number.isFinite(maxBytesOverride) && maxBytesOverride > 0 ? maxBytesOverride : TOOL_RESPONSE_MAX;

  let budget = effectiveMax - 256;
  while (budget > 64) {
    const budgeted = enforceBudget(rawStr, undefined, budget);
    const candidate = {
      content: [{ type: 'text', text: budgeted.text, truncated: true }]
    };
    try {
      const json = JSON.stringify(candidate);
      if (Buffer.byteLength(json, 'utf8') <= effectiveMax) {
        onBranchHit?.('while-loop');
        return candidate;
      }
    } catch (err) {
      if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
        throw err;
      }
    }
    budget = Math.floor(budget * 0.8);
  }
  const tinyBudget = enforceBudget(rawStr, undefined, Math.min(256, effectiveMax));
  const tinyCandidate = {
    content: [{ type: 'text', text: tinyBudget.text, truncated: true }]
  };
  try {
    const json = JSON.stringify(tinyCandidate);
    if (Buffer.byteLength(json, 'utf8') <= effectiveMax) {
      onBranchHit?.('tiny-fallback');
      return tinyCandidate;
    }
  } catch (err) {
    if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
      throw err;
    }
  }

  // Final terminal fallback with explicit serialized byte length verification
  const finalCandidate = {
    content: [{ type: 'text', text: '[Result too large]', truncated: true }]
  };
  try {
    const json = JSON.stringify(finalCandidate);
    if (Buffer.byteLength(json, 'utf8') <= effectiveMax) {
      onBranchHit?.('final-fallback');
      return finalCandidate;
    }
  } catch (err) {
    if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
      throw err;
    }
  }

  // Absolute minimal safe fallback guaranteed to be within limit, explicitly serialized and verified
  const minimalCandidate = {
    content: [{ type: 'text', text: '', truncated: true }]
  };
  try {
    const json = JSON.stringify(minimalCandidate);
    if (Buffer.byteLength(json, 'utf8') <= effectiveMax) {
      onBranchHit?.('minimal-fallback');
      return minimalCandidate;
    }
  } catch (err) {
    if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
      throw err;
    }
  }

  // Impossible-budget contract: effectiveMax is smaller than minimum valid MCP envelope size (~53 bytes). Throw explicit RangeError.
  throw new RangeError(`Impossible budget: effectiveMax (${effectiveMax}) is too small to satisfy minimum MCP response envelope size.`);
}

export function enforceResultBudget(result: unknown): unknown {
  if (result === undefined || result === null || typeof result === 'function' || typeof result === 'symbol') {
    let textVal = '';
    try {
      textVal = typeof result === 'function' ? result.toString() : String(result);
    } catch (err) {
      if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
        throw err;
      }
      textVal = '[Non-stringifiable value]';
    }
    result = { content: [{ type: 'text', text: textVal }] };
  }

  let safeObj: any;
  try {
    safeObj = sanitizeObject(result);
  } catch (err) {
    if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
      throw err;
    }
    let str = '[Non-serializable result]';
    try {
      str = String(result);
    } catch (strErr) {
      if (strErr instanceof ReferenceError || strErr instanceof SyntaxError || strErr instanceof RangeError) {
        throw strErr;
      }
      str = '[Hostile or Non-stringifiable Object]';
    }
    return makeBoundedFallback(str);
  }

  if (safeObj === undefined) {
    let textVal = '[Undefined result]';
    try {
      textVal = String(result);
    } catch (err) {
      if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
        throw err;
      }
    }
    safeObj = { content: [{ type: 'text', text: textVal }] };
  }

  try {
    const initialJson = JSON.stringify(safeObj);
    if (Buffer.byteLength(initialJson, 'utf8') <= TOOL_RESPONSE_MAX) {
      return safeObj;
    }
  } catch (err) {
    if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
      throw err;
    }
  }

  if (typeof safeObj === 'object' && safeObj !== null && 'content' in safeObj && Array.isArray(safeObj.content)) {
    const r = safeObj;
    const content = r.content as Array<unknown>;

    const minimalMeta = r.metadata && typeof r.metadata === 'object' ? { summary: '[Metadata truncated due to size limit]' } : undefined;

    const availableForContent = Math.max(1024, TOOL_RESPONSE_MAX - 512);
    const perItemBudget = Math.floor(availableForContent / Math.max(1, content.length));

    const newContent = content.map(item => {
      if (item && typeof item === 'object' && 'type' in item && (item as Record<string, unknown>)['type'] === 'text' && 'text' in item && typeof (item as Record<string, unknown>)['text'] === 'string') {
        const textVal = (item as Record<string, unknown>)['text'] as string;
        const budgeted = enforceBudget(textVal, undefined, perItemBudget);
        return {
          ...(item as object),
          text: budgeted.text,
          truncated: true,
        };
      }
      return item;
    });

    const modified: Record<string, unknown> = {
      ...r,
      content: newContent
    };
    if (minimalMeta) {
      modified['metadata'] = minimalMeta;
    } else {
      delete modified['metadata'];
    }

    try {
      const modJson = JSON.stringify(modified);
      if (Buffer.byteLength(modJson, 'utf8') <= TOOL_RESPONSE_MAX) {
        return modified;
      }
    } catch (err) {
      if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
        throw err;
      }
    }
  }

  const rawStr = (() => {
    try {
      return JSON.stringify(safeObj, null, 2);
    } catch (err) {
      if (err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
        throw err;
      }
      let safeRaw = '[Non-stringifiable Object]';
      try {
        safeRaw = String(safeObj);
      } catch (strErr) {
        if (strErr instanceof ReferenceError || strErr instanceof SyntaxError || strErr instanceof RangeError) {
          throw strErr;
        }
      }
      return safeRaw;
    }
  })();

  return makeBoundedFallback(rawStr);
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  private indexers = new Map<string, Indexer>();

  constructor() {
    this.registerDefaults();
  }

  private getIndexerForProject(proj: ProjectInfo): Indexer {
    const resolvedRoot = path.resolve(proj.rootPath);
    let indexer = this.indexers.get(proj.id) || this.indexers.get(resolvedRoot);
    if (!indexer) {
      indexer = Indexer.getOrCreate(resolvedRoot);
      this.indexers.set(proj.id, indexer);
      this.indexers.set(resolvedRoot, indexer);
    }
    return indexer;
  }

  private authenticatedSessions = new Map<string, {
    projects: ProjectInfo[];
    createdAt: number;
    bound: boolean;
    /** Immutable workspace selected for, or bound to, this session. */
    boundWorkspaceId?: string;
  }>();
  private readonly SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

  private usedNonces = new Map<string, number>();

  /**
   * Resolve the candidate HMAC keys for envelope verification.
   *
   * Contract (see relay/src/core/key-contract.ts):
   * - A dedicated signing key (`envelopeSigningKey`) is the key the relay signs
   *   envelopes with. It is distributed during pairing and stored in VS Code
   *   SecretStorage — never in workspace settings, logs, or protocol frames.
   * - `tokenSecret` / `deviceKey` are accepted only as explicit, configured
   *   fallbacks for single-secret deployments; an envelope signed with any other
   *   key is rejected.
   *
   * The envelope's non-secret `kid` selects the key deterministically.
   */
  private resolveVerificationKeys(secretInput?: unknown): string[] {
    return resolveSigningKeys(secretInput);
  }

  public bindSession(sessionId: string, authEnvelope: any, secret?: string | Record<string, unknown>) {
    if (!sessionId || typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new Error('not_allowed: Session ID is mandatory');
    }

    const keys = this.resolveVerificationKeys(secret);
    if (keys.length === 0) {
      throw new Error('not_allowed: A configured signing secret is required to verify an authorization envelope (no insecure defaults)');
    }

    if (!authEnvelope || Array.isArray(authEnvelope) || typeof authEnvelope !== 'object') {
      throw new Error('not_allowed: Raw project arrays are prohibited; a signed authorization envelope is required');
    }

    const env = authEnvelope;
    if (env.v !== 1) {
      throw new Error('not_allowed: Authorization envelope version is unsupported');
    }
    if (!env.sessionId || typeof env.sessionId !== 'string' || env.sessionId !== sessionId) {
      throw new Error('not_allowed: Authorization envelope session ID is missing or does not match session');
    }
    if (typeof env.expiresAt !== 'number' || !Number.isFinite(env.expiresAt) || Date.now() > env.expiresAt) {
      throw new Error('not_allowed: Authorization envelope has expired or lacks expiration');
    }
    if (!env.nonce || typeof env.nonce !== 'string') {
      throw new Error('not_allowed: Authorization envelope nonce is missing or invalid');
    }
    if (!env.signature || typeof env.signature !== 'string' || !/^[0-9a-f]+$/i.test(env.signature)) {
      throw new Error('not_allowed: Authorization envelope signature is missing');
    }
    if (env.projects !== undefined && !Array.isArray(env.projects)) {
      throw new Error('not_allowed: Authorization envelope projects are malformed');
    }
    if (env.tenantId !== undefined && typeof env.tenantId !== 'string') {
      throw new Error('not_allowed: Authorization envelope tenant identity is malformed');
    }

    const payload = envelopePayload(env.sessionId, env.tenantId, env.expiresAt, env.nonce, env.projects || []);

    // `kid` (if present) pins the key: only a key that hashes to it may verify.
    const kid = typeof env.kid === 'string' && env.kid ? env.kid : undefined;
    const keyRing = kid
      ? keys.filter(k => envelopeKeyId(k) === kid)
      : keys;
    if (keyRing.length === 0) {
      throw new Error('not_allowed: Authorization envelope was signed with an unknown key id');
    }

    let verified = false;
    let lastErr: unknown = null;
    for (const key of keyRing) {
      try {
        const expectedSig = crypto.createHmac('sha256', key).update(payload).digest('hex');
        const sigBuf = Buffer.from(env.signature, 'hex');
        const expectedBuf = Buffer.from(expectedSig, 'hex');
        if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
          verified = true;
          break;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    if (!verified) {
      throw new Error('not_allowed: Invalid authorization envelope signature validation failed');
    }

    // Purge expired nonces
    const now = Date.now();
    for (const [nonce, expiresAt] of this.usedNonces.entries()) {
      if (now > expiresAt) {
        this.usedNonces.delete(nonce);
      }
    }

    // Validate replay (nonce check) AFTER all structural, expiration, and cryptographic signature validations pass
    if (this.usedNonces.has(env.nonce)) {
      throw new Error('not_allowed: Authorization envelope nonce replay detected');
    }

    // Bounded replay tracking (max 10000 nonces, fail closed if capacity exhausted)
    if (this.usedNonces.size >= 10000) {
      throw new Error('not_allowed: Authorization envelope nonce cache capacity exhausted; failing closed');
    }
    this.usedNonces.set(env.nonce, env.expiresAt);

    const projectsList = env.projects || [];
    const authorizedProjects = projectsList.map((p: any) => Object.freeze({
      id: String(p.id || ''),
      name: String(p.name || ''),
      rootPath: String(p.rootPath || ''),
      fileCount: p.fileCount || 0,
      lastChange: p.lastChange || '',
    })).filter((p: ProjectInfo) => p.id && p.name && p.rootPath);

    const frozenProjects = Object.freeze([...authorizedProjects]);

    const existing = this.authenticatedSessions.get(sessionId);
    if (existing && existing.bound) {
      // Immutable bindings: once bound, subsequent re-binding with different/expanded projects must be rejected (scope escalation prevention)
      const existingIds = new Set(existing.projects.map(p => p.id));
      const newIds = new Set(frozenProjects.map(p => p.id));
      if (existingIds.size !== newIds.size || [...newIds].some(id => !existingIds.has(id))) {
        throw new Error('not_allowed: Session binding is immutable and cannot be modified or escalated');
      }
      return;
    }

    this.authenticatedSessions.set(sessionId, {
      projects: frozenProjects as unknown as ProjectInfo[],
      createdAt: Date.now(),
      bound: true,
    });
  }

  public invalidateSession(sessionId: string) {
    if (!sessionId) return;
    this.authenticatedSessions.delete(sessionId);
  }

  /**
   * Establish the immutable workspace binding for an authenticated session.
   * The workspace must be authorized by the session's signed envelope. Once set
   * it cannot be changed: no tool argument may switch a bound session elsewhere.
   */
  public bindWorkspace(sessionId: string, workspaceId: string): void {
    if (!sessionId || typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new Error('not_allowed: Session ID is mandatory for workspace binding');
    }
    if (!workspaceId || typeof workspaceId !== 'string' || !workspaceId.trim()) {
      throw new Error('not_allowed: Workshop ID is mandatory for workspace binding');
    }
    const sessionAuth = this.authenticatedSessions.get(sessionId);
    if (!sessionAuth) {
      throw new Error(`not_allowed: Session ${sessionId} is not authenticated or authorized`);
    }
    const authorized = sessionAuth.projects.some(p => p.id === workspaceId);
    if (!authorized) {
      throw new Error(`not_allowed: Workspace ${workspaceId} is not authorized for session ${sessionId}`);
    }
    if (sessionAuth.boundWorkspaceId && sessionAuth.boundWorkspaceId !== workspaceId) {
      throw new Error(`not_allowed: Workspace binding is immutable for session ${sessionId}`);
    }
    sessionAuth.boundWorkspaceId = workspaceId;
  }

  public getBoundWorkspace(sessionId: string): string | null {
    return this.authenticatedSessions.get(sessionId)?.boundWorkspaceId ?? null;
  }

  private resolveProject(projectIdentifier?: string, client?: string): ProjectInfo {
    if (!client || typeof client !== 'string' || !client.trim()) {
      throw new Error('not_allowed: Client/session identity is mandatory for workspace resolution');
    }
    const sessionAuth = this.authenticatedSessions.get(client);
    if (!sessionAuth) {
      throw new Error(`not_allowed: Session ${client} is not authenticated or authorized (explicit pre-authorization required)`);
    }

    // Real session TTL enforcement
    if (Date.now() - sessionAuth.createdAt > this.SESSION_TTL_MS) {
      this.authenticatedSessions.delete(client);
      throw new Error(`not_allowed: Session ${client} has expired (TTL exceeded)`);
    }

    const authProjects = sessionAuth.projects;
    if (authProjects.length === 0) {
      throw new Error(`not_allowed: Session ${client} has no authorized workspaces (fail closed)`);
    }

    // Immutable workspace binding wins over any caller-supplied project argument.
    // Once a session is bound, a different project argument is a spoofing attempt.
    const boundId = sessionAuth.boundWorkspaceId;
    if (boundId) {
      const boundProject = authProjects.find(p => p.id === boundId);
      if (!boundProject) {
        throw new Error(`not_allowed: Bound workspace ${boundId} is no longer authorized for session ${client}`);
      }
      if (projectIdentifier) {
        const requested = this.matchProject(projectIdentifier, authProjects);
        if (!requested || requested.id !== boundId) {
          throw new Error(
            `not_allowed: Session ${client} is bound to workspace ${boundId}; ` +
            `project argument "${projectIdentifier}" cannot switch the bound workspace`
          );
        }
      }
      return boundProject;
    }

    let found: ProjectInfo;
    if (!projectIdentifier) {
      if (authProjects.length > 1) {
        throw new Error('not_allowed: Multiple authorized workspaces require an explicit project identifier for this session');
      }
      found = authProjects[0]!;
    } else {
      const matches = this.matchProject(projectIdentifier, authProjects);
      if (!matches) {
        throw new Error(`not_allowed: Project ${projectIdentifier} not found or unauthorized for session ${client} (cross-workspace denial)`);
      }
      found = matches;
    }

    return found;
  }

  /**
   * Match a project identifier (workspace id or canonical root) uniquely.
   * Returns undefined when there is no match or when the id is ambiguous.
   */
  private matchProject(identifier: string, projects: ProjectInfo[]): ProjectInfo | undefined {
    const resolvedTarget = path.resolve(identifier);
    const canonicalTarget = getCanonicalWorkspaceRoot(identifier);
    const matches = projects.filter(p =>
      p.id === identifier ||
      path.resolve(p.rootPath) === resolvedTarget ||
      getCanonicalWorkspaceRoot(p.rootPath) === canonicalTarget
    );
    if (matches.length !== 1) return undefined;
    return matches[0];
  }

  private registerDefaults() {
    this.register({
      name: 'echo',
      title: 'Echo',
      description: 'Echo back input arguments for testing',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text to echo' },
        },
        required: ['text'],
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const text = args['text'] !== undefined ? String(args['text']) : JSON.stringify(args);
        return {
          content: [{ type: 'text', text }],
        };
      },
    });

    this.register({
      name: 'list_projects',
      title: 'List Projects',
      description: 'List open projects and workspace folders in VS Code',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      annotations: { readOnlyHint: true },
      handler: async (_args, client = 'default-client') => {
        const projects = getEnabledProjects();
        const payload = JSON.stringify({ projects, count: projects.length }, null, 2);

        if (projects.length > 0) {
          logAudit(projects[0]!.rootPath, {
            time: new Date().toISOString(),
            tool: 'list_projects',
            argsSummary: '{}',
            bytesReturned: Buffer.byteLength(payload, 'utf8'),
            redactedCount: 0,
          });
        }

        return {
          content: [{ type: 'text', text: payload }],
        };
      },
    });

    this.register({
      name: 'read_files',
      title: 'Read Files',
      description: 'Read one or more files or file pages from a project workspace',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          path: { type: 'string', description: 'Single file path relative to project root' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Array of file paths relative to project root' },
          cursor: { type: 'string', description: 'Opaque paging cursor' },
          startLine: { type: 'number', description: 'Optional start line number' },
          endLine: { type: 'number', description: 'Optional end line number' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;

        let pathsToRead: string[] = [];
        if (typeof args['path'] === 'string') {
          pathsToRead.push(args['path']);
        }
        if (Array.isArray(args['paths'])) {
          for (const p of args['paths']) {
            if (typeof p === 'string') pathsToRead.push(p);
          }
        }

        const cursorStr = typeof args['cursor'] === 'string' ? args['cursor'] : undefined;
        if (cursorStr && pathsToRead.length === 0) {
          const decoded = decodeCursor(cursorStr);
          if (decoded) {
            pathsToRead.push(decoded.path);
          }
        }

        if (pathsToRead.length === 0) {
          throw new Error('bad_args: Either path, paths, or valid cursor is required');
        }

        const results = [];
        let totalRedacted = 0;

        for (const filePath of pathsToRead) {
          let startOffset = 0;
          let startLine = typeof args['startLine'] === 'number' ? args['startLine'] : 1;
          const endLine = typeof args['endLine'] === 'number' ? args['endLine'] : undefined;

          if (cursorStr) {
            const decoded = decodeCursor(cursorStr);
            if (decoded && decoded.path === filePath) {
              startOffset = decoded.offset;
              startLine = decoded.line;
            }
          }

          const fileRes = readProjectFile(rootPath, filePath);
          totalRedacted += fileRes.redactedCount;

          if (fileRes.error) {
            results.push({
              path: filePath,
              error: fileRes.error,
              binary: fileRes.binary,
            });
            continue;
          }

          if (fileRes.content !== undefined) {
            let pageText = fileRes.content;
            let nextCursor: string | undefined = undefined;

            if (endLine !== undefined && typeof args['startLine'] === 'number') {
              const lines = fileRes.content.split(/\r?\n/);
              const sliceLines = lines.slice(startLine - 1, endLine);
              pageText = sliceLines.join('\n');
            } else {
              const pageRes = readPage(fileRes.content, filePath, startOffset, startLine);
              pageText = pageRes.content;
              nextCursor = pageRes.nextCursor;
            }

            results.push({
              path: filePath,
              content: pageText,
              nextCursor,
              binary: false,
              size: fileRes.size,
              redactedCount: fileRes.redactedCount,
            });
          }
        }

        const jsonStr = JSON.stringify({ results }, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'read_files',
          argsSummary: JSON.stringify({ paths: pathsToRead }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: totalRedacted,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'search_code',
      title: 'Search Code',
      description: 'Search for text or regex pattern across codebase files',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          query: { type: 'string', description: 'Search query string' },
          regex: { type: 'boolean', description: 'Treat query as regex' },
          glob: { type: 'boolean', description: 'Glob file filter' },
          cursor: { type: 'string', description: 'Paging cursor' },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const query = String(args['query'] || '');
        const isRegex = Boolean(args['regex']);
        const globFilter = typeof args['glob'] === 'string' ? args['glob'] : undefined;

        const searchRes = searchCode(proj.rootPath, query, isRegex, globFilter);
        const jsonStr = JSON.stringify(searchRes, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'search_code',
          argsSummary: JSON.stringify({ query, isRegex, globFilter }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'git_history',
      title: 'Git History',
      description: 'Get git commit history and changes for a project or file',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          path: { type: 'string', description: 'Optional file path filter' },
          since: { type: 'string', description: 'Optional since date (e.g. 2 weeks ago)' },
          limit: { type: 'number', description: 'Max commits to return' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const filePath = typeof args['path'] === 'string' ? args['path'] : undefined;
        const since = typeof args['since'] === 'string' ? args['since'] : undefined;
        const limit = typeof args['limit'] === 'number' ? args['limit'] : 20;

        const commits = await getGitHistory(proj.rootPath, filePath, since, limit);
        const jsonStr = JSON.stringify({ commits, count: commits.length }, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'git_history',
          argsSummary: JSON.stringify({ path: filePath, limit }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'diagnostics',
      title: 'Diagnostics',
      description: 'Get compiler and linter diagnostics/errors from VS Code',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          path: { type: 'string', description: 'Optional file path filter' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const diags = getDiagnostics(proj.rootPath);

        const filePathFilter = typeof args['path'] === 'string' ? args['path'] : undefined;
        const filtered = filePathFilter ? diags.filter(d => d.path === filePathFilter) : diags;

        const jsonStr = JSON.stringify({ diagnostics: filtered, count: filtered.length }, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'diagnostics',
          argsSummary: JSON.stringify({ path: filePathFilter }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'repo_map',
      title: 'Repository Map',
      description: 'Get a concise overview of the codebase architecture, entry points, and module exports',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          depth: { type: 'number', description: 'Directory depth (default 2)' },
          path: { type: 'string', description: 'Optional subpath filter' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const depth = typeof args['depth'] === 'number' ? args['depth'] : 2;
        const subpath = typeof args['path'] === 'string' ? args['path'] : undefined;

        const indexer = this.getIndexerForProject(proj);
        await indexer.ensureReady();

        const mapText = buildRepoMap(proj.rootPath, indexer.getStore(), { depth, path: subpath });
        const budgeted = enforceBudget(mapText);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'repo_map',
          argsSummary: JSON.stringify({ depth, path: subpath }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'find_symbol',
      title: 'Find Symbol',
      description: 'Find functions, classes, interfaces, and methods by name, with optional references',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          name: { type: 'string', description: 'Symbol name to search for' },
          kind: { type: 'string', description: 'Optional symbol kind (function, class, method, interface, type, enum, const)' },
          references: { type: 'boolean', description: 'Whether to find references across the codebase' },
        },
        required: ['name'],
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const name = String(args['name'] || '');
        const kind = typeof args['kind'] === 'string' ? args['kind'] : undefined;
        const references = Boolean(args['references']);

        const indexer = this.getIndexerForProject(proj);
        await indexer.ensureReady();

        const symbols = findSymbol(proj.rootPath, indexer.getStore(), { name, kind, references });
        const jsonStr = JSON.stringify({ symbols, count: symbols.length }, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'find_symbol',
          argsSummary: JSON.stringify({ name, kind, references }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'dependency_graph',
      title: 'Dependency Graph',
      description: 'Get project dependency graph, resolved imports, circular cycles, and core hubs with optional pagination and adjacency offsets',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          limit: { type: 'number', description: 'Max nodes to return per page' },
          offset: { type: 'number', description: 'Pagination offset' },
          importsOffset: { type: 'number', description: 'Adjacency offset for imports' },
          resolvedImportsOffset: { type: 'number', description: 'Adjacency offset for resolvedImports' },
          dependentsOffset: { type: 'number', description: 'Adjacency offset for dependents' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const limit = typeof args['limit'] === 'number' ? args['limit'] : undefined;
        const offset = typeof args['offset'] === 'number' ? args['offset'] : undefined;
        const importsOffset = typeof args['importsOffset'] === 'number' ? args['importsOffset'] : undefined;
        const resolvedImportsOffset = typeof args['resolvedImportsOffset'] === 'number' ? args['resolvedImportsOffset'] : undefined;
        const dependentsOffset = typeof args['dependentsOffset'] === 'number' ? args['dependentsOffset'] : undefined;
        const proj = this.resolveProject(projectArg, client);

        const indexer = this.getIndexerForProject(proj);
        await indexer.ensureReady();

        const graph = buildDependencyGraph(proj.rootPath, indexer.getStore(), {
          limit,
          offset,
          importsOffset,
          resolvedImportsOffset,
          dependentsOffset,
        });
        const jsonStr = JSON.stringify(graph, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'dependency_graph',
          argsSummary: JSON.stringify({ limit, offset, importsOffset, resolvedImportsOffset, dependentsOffset }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'prepare_task_context',
      title: 'Prepare Task Context',
      description: 'Prepare focused, budgeted task context identifying relevant files, symbols, prior decisions, and dependencies for a given development task',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          task: { type: 'string', description: 'Development task description or objective' },
          maxBytes: { type: 'number', description: 'Optional maximum bytes budget' },
          options: {
            type: 'object',
            description: 'Optional context-shaping configuration; participates in the context fingerprint and cache key',
            properties: {
              maxRelevantFiles: { type: 'number', description: 'Maximum relevant files to return' },
              maxRelevantSymbols: { type: 'number', description: 'Maximum relevant symbols to return' },
              includeSnippets: { type: 'boolean', description: 'Include source snippets for relevant files' },
              snippetLines: { type: 'number', description: 'Maximum lines in each source snippet' },
              repoMapDepth: { type: 'number', description: 'Repository map depth used for architecture summary' },
            },
          },
        },
        required: ['task'],
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const task = String(args['task'] || '');
        const maxBytes = typeof args['maxBytes'] === 'number' ? args['maxBytes'] : undefined;
        const options = args['options'] && typeof args['options'] === 'object' && !Array.isArray(args['options'])
          ? args['options'] as Parameters<typeof prepareTaskContext>[4]
          : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;

        const indexer = this.getIndexerForProject(proj);
        await indexer.ensureReady();
        const store = indexer.getStore();

        const contextPkg = prepareTaskContext(rootPath, store, task, maxBytes, options);
        const finalJson = JSON.stringify(contextPkg, null, 2);
        const finalBudgeted = enforceBudget(finalJson, undefined, maxBytes);

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'prepare_task_context',
          argsSummary: JSON.stringify({ task, maxBytes, options }),
          bytesReturned: Buffer.byteLength(finalBudgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: finalBudgeted.text }],
        };
      },
    });

    // Genuine task-context preparation tool: resume_context
    this.register({
      name: 'resume_context',
      title: 'Resume Context',
      description: 'Call first in a new conversation to load prior memory notes, brief, changed files since last session, open questions, pending approvals, diagnostics, and repository architecture',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;

        const indexer = this.getIndexerForProject(proj);
        await indexer.ensureReady();
        const store = indexer.getStore();
        const currentFiles = store.getAll();

        const notes = loadMemoryNotes(rootPath);
        const brief = getLatestBrief(notes);
        const changes = changesSince(rootPath, currentFiles);
        const searchedNotes = searchMemoryNotes(notes, undefined, undefined, currentFiles);
        const openQuestions = searchedNotes.filter(n => n.kind === 'question');
        const nonBriefNotes = searchedNotes.filter(n => n.kind !== 'brief');
        const pendingApprovals = loadPendingApprovals(rootPath).filter(r => r.status === 'pending');
        const diags = getDiagnostics(rootPath);
        const repoMap = buildRepoMap(rootPath, store, { depth: 2 });
        const metadata = store.getMetadata();
        const auditLogs = loadAuditLogs(rootPath);

        const taskContext = {
          sessionResumedAt: new Date().toISOString(),
          project: {
            name: proj.name,
            rootPath: rootPath,
            fileCount: Object.keys(currentFiles).length,
            indexMetadata: metadata,
          },
          memory: {
            brief,
            decisions: nonBriefNotes.filter(n => n.kind === 'decision'),
            openQuestions,
            notes: nonBriefNotes,
          },
          gitChangesSinceLastSession: changes,
          pendingApprovals,
          diagnostics: diags.slice(0, 20),
          repositoryMapSummary: repoMap.split('\n').slice(0, 40).join('\n'),
          corruptionWarnings: {
            memory: getMemoryCorruptionWarnings(rootPath),
            audit: getAuditCorruptionWarnings(rootPath),
          },
        };

        const payload = JSON.stringify(taskContext, null, 2);
        const budgeted = enforceBudget(payload);

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'resume_context',
          argsSummary: '{}',
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'remember',
      title: 'Remember Note',
      description: 'Store an important finding, decision, question, or brief before finishing the conversation',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          topic: { type: 'string', description: 'Topic (max 80 chars)' },
          note: { type: 'string', description: 'Note text (max 4000 chars)' },
          files: { type: 'array', items: { type: 'string' }, description: 'Optional related file paths' },
          kind: { type: 'string', enum: ['note', 'decision', 'question', 'brief'], description: 'Note kind' },
        },
        required: ['topic', 'note'],
      },
      handler: async (args, client) => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;

        const indexer = this.getIndexerForProject(proj);
        await indexer.ensureReady();
        const currentFiles = indexer.getStore().getAll();

        const topic = String(args['topic'] || '');
        const noteText = String(args['note'] || '');
        const kindArg = (['note', 'decision', 'question', 'brief'].includes(String(args['kind'])) ? args['kind'] : 'note') as any;

        const appendInput: {
          topic: string;
          note: string;
          kind?: 'note' | 'decision' | 'question' | 'brief';
          by?: string;
          files?: string[];
        } = {
          topic,
          note: noteText,
          kind: kindArg,
          by: client || 'claude',
        };
        if (Array.isArray(args['files'])) {
          appendInput.files = args['files'].map(String);
        }

        const stored = appendMemoryNote(rootPath, appendInput, currentFiles);

        if (kindArg === 'brief') {
          compactMemory(rootPath);
        }

        const responseText = JSON.stringify({ success: true, id: stored.id, topic: stored.topic, kind: stored.kind });

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'remember',
          argsSummary: JSON.stringify({ topic, kind: kindArg }),
          bytesReturned: Buffer.byteLength(responseText, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: responseText }],
        };
      },
    });

    this.register({
      name: 'recall',
      title: 'Recall Memory',
      description: 'Search project memory notes and decisions by query or topic',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          query: { type: 'string', description: 'Search query string' },
          topic: { type: 'string', description: 'Topic filter' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;

        const indexer = this.getIndexerForProject(proj);
        await indexer.ensureReady();
        const currentFiles = indexer.getStore().getAll();

        const query = typeof args['query'] === 'string' ? args['query'] : undefined;
        const topic = typeof args['topic'] === 'string' ? args['topic'] : undefined;

        const notes = loadMemoryNotes(rootPath);
        const results = searchMemoryNotes(notes, query, topic, currentFiles);

        const payload = JSON.stringify({ notes: results, count: results.length }, null, 2);
        const budgeted = enforceBudget(payload);

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'recall',
          argsSummary: JSON.stringify({ query, topic }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'progress_report',
      title: 'Progress Report',
      description: 'Get project progress report based on milestones or modules',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;

        const indexer = this.getIndexerForProject(proj);
        await indexer.ensureReady();

        const store = indexer.getStore();
        const meta = store.getMetadata();
        const reportJson = generateProgressReport(rootPath, {
          files: store.getAll(),
          formatVersion: meta.formatVersion,
          parserVersion: meta.parserVersion,
          projectRootHash: meta.projectRootHash,
          indexedAt: meta.indexedAt,
          toolVersion: meta.toolVersion,
          fileCount: meta.fileCount,
        });
        const budgeted = enforceBudget(reportJson);

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'progress_report',
          argsSummary: '{}',
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'save_plan',
      title: 'Save Plan',
      description: 'Save an implementation plan in .planner/ without overwriting existing files',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          title: { type: 'string', description: 'Plan title' },
          markdown: { type: 'string', description: 'Plan markdown content' },
        },
        required: ['title', 'markdown'],
      },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;

        const title = String(args['title'] || '');
        const markdown = String(args['markdown'] || '');

        if (!title || !markdown) {
          throw new Error('bad_args: title and markdown are required for save_plan');
        }

        const savedPath = savePlan(rootPath, title, markdown);
        const resText = JSON.stringify({ success: true, path: savedPath });

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'save_plan',
          argsSummary: JSON.stringify({ title }),
          bytesReturned: Buffer.byteLength(resText, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: resText }],
        };
      },
    });

    this.register({
      name: 'execute_workflow',
      title: 'Execute Workflow',
      description: 'Orchestrate engineering execution of a plan or workflow through controlled steps with validation and quality checks',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          title: { type: 'string', description: 'Workflow or run title' },
          planPath: { type: 'string', description: 'Optional plan path' },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'Step title' },
                action: { type: 'string', description: 'Step action or command identifier' },
              },
              required: ['title', 'action'],
            },
            description: 'Array of execution steps',
          },
        },
        required: ['title', 'steps'],
      },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;

        const title = String(args['title'] || '');
        const planPath = typeof args['planPath'] === 'string' ? args['planPath'] : undefined;
        const stepInputs = Array.isArray(args['steps']) ? args['steps'] as Array<{ title: string; action: string }> : [];

        if (!title || stepInputs.length === 0) {
          throw new Error('bad_args: title and non-empty steps are required for execute_workflow');
        }

        const run = await runWorkflow(rootPath, title, stepInputs, planPath);
        const resText = JSON.stringify(run, null, 2);
        const budgeted = enforceBudget(resText);

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'execute_workflow',
          argsSummary: JSON.stringify({ title, planPath, stepCount: stepInputs.length }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'list_executions',
      title: 'List Executions',
      description: 'List historical engineering execution runs and their step statuses',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;

        const runs = loadExecutionRuns(rootPath);
        const resText = JSON.stringify({ executions: runs, count: runs.length }, null, 2);
        const budgeted = enforceBudget(resText);

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'list_executions',
          argsSummary: '{}',
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'checkpoint',
      title: 'Create Checkpoint',
      description: 'Create a repository snapshot checkpoint and compute changes since last checkpoint',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
        },
      },
      handler: async (args, client = 'default-client') => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;

        const indexer = this.getIndexerForProject(proj);
        await indexer.ensureReady();
        const currentFiles = indexer.getStore().getAll();

        const { snapshot, changes } = createCheckpoint(rootPath, currentFiles);
        const resText = JSON.stringify({ success: true, snapshotAt: snapshot.at, changes }, null, 2);

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'checkpoint',
          argsSummary: '{}',
          bytesReturned: Buffer.byteLength(resText, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: resText }],
        };
      },
    });

    this.register({
      name: 'resolve_approval',
      title: 'Resolve Approval',
      description: 'Explicitly approve or deny a pending approval request',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          requestId: { type: 'string', description: 'Approval request ID' },
          decision: { type: 'string', enum: ['approved', 'denied'], description: 'Decision' },
        },
        required: ['requestId', 'decision'],
      },
      handler: async (args, client) => {
        if (!client || typeof client !== 'string' || !client.trim()) {
          throw new Error('not_allowed: Client identity is mandatory');
        }
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg, client);
        const rootPath = proj.rootPath;
        const requestId = String(args['requestId'] || '');
        const decision = String(args['decision'] || '') as 'approved' | 'denied';

        if (args['decidedBy'] !== undefined || args['clientInfo'] !== undefined || (args['args'] && typeof args['args'] === 'object' && (args['args'] as any)['clientInfo'])) {
          throw new Error('not_allowed: Caller-controlled identity claims in tool arguments (decidedBy / clientInfo) are prohibited and cannot authorize approvals');
        }

        const updated = resolveApprovalRequest(rootPath, requestId, decision, client, client);
        if (!updated) {
          throw new Error(`not_found: Approval request ${requestId} not found`);
        }

        const resText = JSON.stringify({ success: true, request: updated });
        return {
          content: [{ type: 'text', text: resText }],
        };
      },
    });
  }

  public register(tool: ToolDefinition) {
    this.tools.set(tool.name, tool);
  }

  public get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  public listDefinitions() {
    const list: Array<{
      name: string;
      title?: string;
      description: string;
      inputSchema: object;
      annotations?: { readOnlyHint?: boolean };
    }> = [];
    for (const tool of this.tools.values()) {
      const def: {
        name: string;
        title?: string;
        description: string;
        inputSchema: object;
        annotations?: { readOnlyHint?: boolean };
      } = {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      };
      if (tool.title !== undefined) {
        def.title = tool.title;
      }
      if (tool.annotations !== undefined) {
        def.annotations = tool.annotations;
      }
      list.push(def);
    }
    return list;
  }

  public async execute(name: string, args: Record<string, unknown>, client?: string): Promise<unknown> {
    if (!client || typeof client !== 'string' || !client.trim()) {
      throw new Error('not_allowed: Client identity is mandatory');
    }
    const clientId = client;

    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`unknown_tool: Tool ${name} not found`);
    }
    const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
    const proj = this.resolveProject(projectArg, clientId);
    const rootPath = proj.rootPath;
    if (!rootPath) {
      throw new Error('not_found: Project root could not be resolved (fail closed)');
    }

    // Handlers must execute against the resolved workspace, never against a
    // caller-supplied project selector. Re-write the argument to the resolved
    // workspace id so handler-level resolveProject() calls agree with this
    // authorization decision (no spoofing, no mid-request switch).
    const effectiveArgs: Record<string, unknown> = projectArg !== undefined
      ? { ...args, project: proj.id }
      : args;

    if (isDeniedByDefault(rootPath, name)) {
      throw new Error(`not_allowed: Tool ${name} is denied by default configuration`);
    }

    if (requiresApproval(rootPath, name, args)) {
      if (!rootPath) {
        throw new Error(`not_allowed: Tool ${name} requires approval but project root could not be resolved (fail closed)`);
      }
      const status = checkApprovalStatus(rootPath, name, args, clientId);
      if (status === 'denied') {
        throw new Error(`not_allowed: Tool ${name} execution was explicitly denied`);
      }
      if (status !== 'approved') {
        const req = createApprovalRequest(rootPath, name, args, clientId);
        throw new Error(`needs_approval: Tool ${name} requires approval (id: ${req.id})`);
      }
    }

    const startTime = Date.now();
    let result: unknown;
    let status: 'success' | 'error' = 'success';

    try {
      result = await tool.handler(effectiveArgs, client);

      // F-06: Enforce hard ceiling centrally across every ToolRegistry handler
      result = enforceResultBudget(result);

      // Validate result via quality gates upon successful execution
      const gateResult = validateToolResult(tool, result);
      if (!gateResult.valid && gateResult.errors.length > 0) {
        throw new Error(`quality_gate_failed: ${gateResult.errors.join('; ')}`);
      }
    } catch (err: unknown) {
      status = 'error';
      throw err;
    } finally {
      if (rootPath) {
        let responseText = '';
        try {
          if (result !== undefined) {
            responseText = JSON.stringify(result);
          }
        } catch {
          responseText = String(result);
        }

        const redactedCount = redactedInText(responseText);
        const auditEntry = {
          id: 'audit-' + crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          tool: name,
          argsSummary: JSON.stringify(args),
          client: clientId,
          status,
          durationMs: Date.now() - startTime,
          bytesReturned: Buffer.byteLength(responseText, 'utf8'),
          redactedCount,
        };

        logAuditEntry(auditEntry);
        await logAuditEntryPersistent(rootPath, auditEntry);
      }
    }

    return result;
  }
}
