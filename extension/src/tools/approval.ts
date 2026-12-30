import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

export interface ApprovalRule {
  tool: string;
  requiresApproval: boolean;
  condition?: (args: Record<string, unknown>) => boolean;
  approvers?: string[];
}

export interface ApprovalConfig {
  defaultRequiresApproval: boolean;
  rules: ApprovalRule[];
  autoApprove?: string[];
  denyByDefault?: string[];
  approvers?: string[];
}

export interface ApprovalRequest {
  id: string;
  projectRoot: string;
  tool: string;
  args: Record<string, unknown>;
  client: string;
  timestamp: string;
  status: 'pending' | 'approved' | 'denied' | 'used';
  decidedBy?: string;
  decidedAt?: string;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  tool: string;
  argsSummary: string;
  client: string;
  status: 'success' | 'error' | 'approved' | 'denied' | 'needs_approval';
  durationMs: number;
  bytesReturned: number;
  redactedCount: number;
  approvalId?: string;
}

const DEFAULT_CONFIG: ApprovalConfig = {
  defaultRequiresApproval: true, // Unknown tools fail closed by default
  approvers: [], // Fail closed: empty allowlist by default requires explicit configuration
  rules: [
    { tool: 'echo', requiresApproval: false },
    { tool: 'list_projects', requiresApproval: false },
    { tool: 'remember', requiresApproval: false },
    { tool: 'recall', requiresApproval: false },
    { tool: 'resume_context', requiresApproval: false },
    { tool: 'progress_report', requiresApproval: false },
    { tool: 'save_plan', requiresApproval: false },
    { tool: 'dependency_graph', requiresApproval: false },
    { tool: 'repo_map', requiresApproval: false },
    { tool: 'find_symbol', requiresApproval: false },
    { tool: 'read_files', requiresApproval: false },
    { tool: 'search_code', requiresApproval: false },
    { tool: 'git_history', requiresApproval: false },
    { tool: 'diagnostics', requiresApproval: false },
    { tool: 'checkpoint', requiresApproval: false },
    { tool: 'resolve_approval', requiresApproval: false },
    { tool: 'execute_workflow', requiresApproval: true },
  ],
  autoApprove: ['echo', 'list_projects', 'remember', 'recall', 'resume_context', 'progress_report', 'save_plan', 'dependency_graph', 'repo_map', 'find_symbol', 'read_files', 'search_code', 'git_history', 'diagnostics', 'checkpoint', 'resolve_approval'],
  denyByDefault: [],
};

const configCacheMap = new Map<string, ApprovalConfig>();
const requestProjectMap = new Map<string, string>(); // requestId -> projectRoot

export function getConfigPath(projectRoot: string): string {
  return path.join(projectRoot, '.codebridge', 'approvals.json');
}

export function getPendingApprovalsPath(projectRoot: string): string {
  return path.join(projectRoot, '.codebridge', 'approvals-pending.json');
}

export function getAuditPath(projectRoot: string): string {
  return path.join(projectRoot, '.codebridge', 'audit.jsonl');
}

function atomicWrite(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err: any) {
      throw new Error(`persistence_error: Failed to create directory ${dir}: ${err?.message || err}`);
    }
  }
  const tempPath = filePath + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tempPath, content, 'utf-8');
    fs.renameSync(tempPath, filePath);
  } catch (err: any) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {}
    throw new Error(`persistence_error: Failed to persist file ${filePath}: ${err?.message || err}`);
  }
}

// Project-scoped concurrency lock for audit updates (F-10)
const projectAuditLocks = new Map<string, Promise<void>>();

export async function withProjectAuditLock<T>(projectRoot: string, task: () => Promise<T> | T): Promise<T> {
  const resolvedRoot = path.resolve(projectRoot);
  const currentLock = projectAuditLocks.get(resolvedRoot) || Promise.resolve();
  let releaseLock: () => void = () => {};
  const nextLock = new Promise<void>(resolve => {
    releaseLock = resolve;
  });
  projectAuditLocks.set(resolvedRoot, nextLock);

  await currentLock;
  try {
    return await task();
  } finally {
    releaseLock();
    if (projectAuditLocks.get(resolvedRoot) === nextLock) {
      projectAuditLocks.delete(resolvedRoot);
    }
  }
}

export function normalizeArgs(args: Record<string, unknown>): string {
  try {
    const sortedKeys = Object.keys(args).sort();
    const sortedObj: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      sortedObj[k] = args[k];
    }
    return JSON.stringify(sortedObj);
  } catch {
    return JSON.stringify(args);
  }
}

export function loadApprovalConfig(projectRoot: string): ApprovalConfig {
  const resolvedRoot = path.resolve(projectRoot);
  const p = getConfigPath(resolvedRoot);
  try {
    if (fs.existsSync(p)) {
      const data = fs.readFileSync(p, 'utf-8');
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object') {
        const merged = { ...DEFAULT_CONFIG, ...parsed };
        configCacheMap.set(resolvedRoot, merged);
        return merged;
      }
    } else {
      configCacheMap.delete(resolvedRoot);
    }
  } catch (err: any) {
    throw new Error(`config_error: Corrupt configuration at ${p}: ${err?.message || err}`);
  }
  return DEFAULT_CONFIG;
}

export function getApprovalConfig(projectRoot?: string): ApprovalConfig {
  if (projectRoot) {
    return loadApprovalConfig(projectRoot);
  }
  return DEFAULT_CONFIG;
}

export function saveApprovalConfig(projectRoot: string, config: ApprovalConfig): void {
  const resolvedRoot = path.resolve(projectRoot);
  configCacheMap.set(resolvedRoot, config);
  const p = getConfigPath(resolvedRoot);
  atomicWrite(p, JSON.stringify(config, null, 2));
}

export function requiresApproval(projectRoot: string, tool: string, args: Record<string, unknown>): boolean {
  if (!projectRoot) {
    return true; // Fail closed if project root is missing
  }
  const config = loadApprovalConfig(projectRoot);
  if (config.denyByDefault?.includes(tool)) return true;

  const rule = config.rules.find(r => r.tool === tool);
  if (rule) {
    if (rule.condition) {
      return rule.requiresApproval && rule.condition(args);
    }
    return rule.requiresApproval;
  }

  if (config.autoApprove?.includes(tool)) return false;
  return config.defaultRequiresApproval;
}

export function isDeniedByDefault(projectRoot: string, tool: string): boolean {
  if (!projectRoot) return true;
  const config = loadApprovalConfig(projectRoot);
  return config.denyByDefault?.includes(tool) ?? false;
}

export function loadPendingApprovals(projectRoot: string): ApprovalRequest[] {
  const resolvedRoot = path.resolve(projectRoot);
  const p = getPendingApprovalsPath(resolvedRoot);
  try {
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf-8');
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (err: any) {
    throw new Error(`load_error: Failed to load pending approvals from ${p}: ${err?.message || err}`);
  }
  return [];
}

export function savePendingApprovals(projectRoot: string, requests: ApprovalRequest[]): void {
  const resolvedRoot = path.resolve(projectRoot);
  const p = getPendingApprovalsPath(resolvedRoot);
  atomicWrite(p, JSON.stringify(requests, null, 2));
}

export interface AuditCorruptionWarning {
  file: string;
  line: number;
  reason: string;
}

const auditCorruptionWarnings = new Map<string, AuditCorruptionWarning[]>();

export function getAuditCorruptionWarnings(projectRoot: string): AuditCorruptionWarning[] {
  const resolvedRoot = path.resolve(projectRoot);
  return auditCorruptionWarnings.get(resolvedRoot) || [];
}

export function createApprovalRequest(projectRoot: string, tool: string, args: Record<string, unknown>, client?: string): ApprovalRequest {
  if (!projectRoot) {
    throw new Error('not_allowed: Project root required for approval requests (fail closed)');
  }
  const resolvedRoot = path.resolve(projectRoot);
  const requests = loadPendingApprovals(resolvedRoot);
  const normArgs = normalizeArgs(args);
  const clientKey = client || 'unknown';
  const existing = requests.find(r => r.tool === tool && r.client === clientKey && (r.status === 'pending' || r.status === 'approved') && normalizeArgs(r.args) === normArgs);
  if (existing) {
    requestProjectMap.set(existing.id, resolvedRoot);
    return existing;
  }
  const req: ApprovalRequest = {
    id: 'appr-' + crypto.randomUUID(),
    projectRoot: resolvedRoot,
    tool,
    args,
    client: clientKey,
    timestamp: new Date().toISOString(),
    status: 'pending',
  };
  requestProjectMap.set(req.id, resolvedRoot);
  requests.push(req);
  savePendingApprovals(resolvedRoot, requests);
  return req;
}

export function createApprovalRequestWithId(tool: string, args: Record<string, unknown>, client: string): string {
  return 'appr-' + crypto.randomUUID();
}

/**
 * Resolves an approval request using a genuinely trusted approver identity mechanism.
 * Identity Mechanism Requirement: Genuinely trusted approver identity requires a cryptographically verified
 * transport connection identity (or server-authenticated principal session ID, passed via the secure
 * WebSocket connection handshake or MCP transport layer as `client`/`resolverClient`). Caller-supplied
 * parameters inside tool execution arguments (such as `clientInfo.name`, `args.clientInfo`, or `args.decidedBy`)
 * are untrusted user/client input and are strictly ignored or rejected for authorization decisions, preventing
 * privilege escalation via prompt injection or client-controlled payload properties.
 */
export function resolveApprovalRequest(projectRoot: string, requestId: string, decision: 'approved' | 'denied', decidedBy: string, resolverClient: string): ApprovalRequest | null {
  if (!projectRoot) {
    throw new Error('not_allowed: Project root required for approval resolution (fail closed)');
  }
  const resolvedRoot = path.resolve(projectRoot);

  const originalRoot = requestProjectMap.get(requestId);
  if (originalRoot && path.resolve(originalRoot) !== resolvedRoot) {
    throw new Error('not_allowed: Cross-project approval attempt rejected');
  }

  const config = loadApprovalConfig(resolvedRoot);
  const requests = loadPendingApprovals(resolvedRoot);
  const req = requests.find(r => r.id === requestId);
  if (!req) return null;

  if (path.resolve(req.projectRoot) !== resolvedRoot) {
    throw new Error('not_allowed: Cross-project approval attempt rejected');
  }

  if (req.status !== 'pending') {
    throw new Error(`approval_error: Request ${requestId} is already in terminal state '${req.status}' and cannot be re-resolved`);
  }

  // Allowlist enforcement (F-01)
  const rule = config.rules.find(r => r.tool === req.tool);
  const allowedApprovers = rule?.approvers || config.approvers;

  if (!allowedApprovers || !Array.isArray(allowedApprovers) || allowedApprovers.length === 0) {
    throw new Error('not_allowed: Approver allowlist is missing or empty (fail closed)');
  }

  const approverId = decidedBy || '';
  if (!allowedApprovers.includes(approverId)) {
    throw new Error(`not_allowed: Approver '${approverId}' is not authorized by the allowlist`);
  }

  // Prevent client self-approval
  if (req.client && req.client === approverId) {
    throw new Error(`not_allowed: Client '${approverId}' cannot approve its own request (self-approval prohibited)`);
  }

  // Prevent spoofed identity claims and mandate authenticated connection identity (F-01)
  if (!resolverClient || typeof resolverClient !== 'string' || !resolverClient.trim()) {
    throw new Error('not_allowed: Resolver client connection identity is mandatory (fail closed)');
  }
  if (resolverClient !== approverId) {
    throw new Error(`not_allowed: Client connection '${resolverClient}' cannot claim approver identity '${approverId}' (spoofed identity rejected)`);
  }

  req.status = decision;
  req.decidedBy = approverId;
  req.decidedAt = new Date().toISOString();
  savePendingApprovals(resolvedRoot, requests);
  return req;
}

export function checkApprovalStatus(projectRoot: string, tool: string, args: Record<string, unknown>, client: string): 'approved' | 'denied' | 'pending' | 'used' | 'none' {
  if (!projectRoot) return 'denied';
  if (!client || typeof client !== 'string' || !client.trim()) {
    throw new Error('not_allowed: Client identity is mandatory in checkApprovalStatus()');
  }
  const resolvedRoot = path.resolve(projectRoot);
  const requests = loadPendingApprovals(resolvedRoot);
  const normArgs = normalizeArgs(args);

  let req: ApprovalRequest | undefined;
  for (let i = requests.length - 1; i >= 0; i--) {
    const r = requests[i]!;
    if (r.tool === tool && r.client === client && normalizeArgs(r.args) === normArgs) {
      req = r;
      break;
    }
  }

  if (!req) return 'none';
  if (req.status === 'approved') {
    req.status = 'used';
    savePendingApprovals(resolvedRoot, requests);
    return 'approved';
  }
  return req.status;
}

// Audit redaction patterns (F-07)
export function redactSensitiveText(text: string): { redactedText: string; count: number } {
  let count = 0;
  const patterns = [
    /(?:api_key|access_key|secret_key|password|passwd|token|auth_token|access_token|secret|private_key)\s*[:=]\s*['"]?[^'"\s]{4,}['"]?/gi,
    /sk-[a-zA-Z0-9]{10,}/g,
    /bearer\s+[a-zA-Z0-9_-]{10,}/gi,
    /ghp_[a-zA-Z0-9]{36}/g,
    /github_pat_[a-zA-Z0-9_]{22,}/g,
    /AKIA[0-9A-Z]{16}/g,
    /eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g,
    /-----BEGIN [A-Z]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z]+ PRIVATE KEY-----/g,
  ];

  let redactedText = text;
  for (const re of patterns) {
    redactedText = redactedText.replace(re, () => {
      count++;
      return '[REDACTED]';
    });
  }
  return { redactedText, count };
}

export function redactedInText(text: string): number {
  return redactSensitiveText(text).count;
}

const MAX_AUDIT_ENTRIES = 10000;

export const auditIO = {
  append: fs.appendFileSync,
};

export function loadAuditLogs(projectRoot: string): AuditEntry[] {
  const resolvedRoot = path.resolve(projectRoot);
  const p = getAuditPath(resolvedRoot);
  const warnings: AuditCorruptionWarning[] = [];
  try {
    if (fs.existsSync(p)) {
      if (fs.statSync(p).isDirectory()) {
        auditCorruptionWarnings.set(resolvedRoot, []);
        return [];
      }
      const content = fs.readFileSync(p, 'utf-8');
      const lines = content.split(/\r?\n/);
      const entries: AuditEntry[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && parsed.id) {
            entries.push(parsed);
          } else {
            warnings.push({
              file: p,
              line: i + 1,
              reason: 'Invalid audit entry structure (missing id)',
            });
          }
        } catch (err: any) {
          warnings.push({
            file: p,
            line: i + 1,
            reason: `JSON parse error: ${err?.message || err}`,
          });
        }
      }
      auditCorruptionWarnings.set(resolvedRoot, warnings);
      return entries.slice(-MAX_AUDIT_ENTRIES);
    }
  } catch (err: any) {
    throw new Error(`load_error: Failed to load audit logs: ${err?.message || err}`);
  }
  auditCorruptionWarnings.set(resolvedRoot, []);
  return [];
}

export function saveAuditLogs(projectRoot: string, entries: AuditEntry[]): void {
  const resolvedRoot = path.resolve(projectRoot);
  const p = getAuditPath(resolvedRoot);
  const lines = entries.slice(-MAX_AUDIT_ENTRIES).map(e => JSON.stringify(e));
  // Use actual newline delimiter (F-09), never literal \n
  atomicWrite(p, lines.join('\n') + (lines.length > 0 ? '\n' : ''));
}

export async function logAuditEntryPersistent(projectRoot: string, entry: AuditEntry): Promise<void> {
  const redactedArgs = redactSensitiveText(entry.argsSummary);
  const sanitizedEntry: AuditEntry = {
    ...entry,
    argsSummary: redactedArgs.redactedText,
    redactedCount: entry.redactedCount + redactedArgs.count,
  };

  await withProjectAuditLock(projectRoot, () => {
    const resolvedRoot = path.resolve(projectRoot);
    const codebridgeDir = path.join(resolvedRoot, '.codebridge');
    if (!fs.existsSync(codebridgeDir)) {
      try {
        fs.mkdirSync(codebridgeDir, { recursive: true });
      } catch {}
    }
    const auditPath = getAuditPath(resolvedRoot);
    const line = JSON.stringify(sanitizedEntry) + '\n';

    try {
      auditIO.append(auditPath, line, 'utf-8');
    } catch {
      try {
        const entries = loadAuditLogs(resolvedRoot);
        entries.push(sanitizedEntry);
        saveAuditLogs(resolvedRoot, entries);
      } catch {
        try {
          saveAuditLogs(resolvedRoot, [sanitizedEntry]);
        } catch {}
      }
    }
  });
}

const auditLogsCache: AuditEntry[] = [];
export function logAuditEntry(entry: AuditEntry): void {
  const redactedArgs = redactSensitiveText(entry.argsSummary);
  const sanitizedEntry: AuditEntry = {
    ...entry,
    argsSummary: redactedArgs.redactedText,
    redactedCount: entry.redactedCount + redactedArgs.count,
  };
  auditLogsCache.push(sanitizedEntry);
  if (auditLogsCache.length > MAX_AUDIT_ENTRIES) {
    auditLogsCache.shift();
  }
}

export function getAuditLogs(): AuditEntry[] {
  return [...auditLogsCache];
}
