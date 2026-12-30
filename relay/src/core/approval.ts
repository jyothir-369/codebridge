import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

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

export interface ApprovalConfig {
  defaultRequiresApproval: boolean;
  approvers?: string[];
  rules: { tool: string; requiresApproval: boolean; approvers?: string[] }[];
}

export function loadApprovalConfig(projectRoot: string): ApprovalConfig {
  const p = path.join(projectRoot, '.codebridge', 'approvals.json');
  try {
    if (fs.existsSync(p)) {
      const data = fs.readFileSync(p, 'utf-8');
      return JSON.parse(data);
    }
  } catch {}
  return { defaultRequiresApproval: true, approvers: [], rules: [] };
}

export function saveApprovalConfig(projectRoot: string, config: ApprovalConfig): void {
  const dir = path.join(projectRoot, '.codebridge');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'approvals.json'), JSON.stringify(config, null, 2), 'utf-8');
}

export function loadPendingApprovals(projectRoot: string): ApprovalRequest[] {
  const p = path.join(projectRoot, '.codebridge', 'approvals-pending.json');
  try {
    if (fs.existsSync(p)) {
      const data = fs.readFileSync(p, 'utf-8');
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

export function savePendingApprovals(projectRoot: string, requests: ApprovalRequest[]): void {
  const dir = path.join(projectRoot, '.codebridge');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'approvals-pending.json'), JSON.stringify(requests, null, 2), 'utf-8');
}

export function createApprovalRequest(projectRoot: string, tool: string, args: Record<string, unknown>, client: string): ApprovalRequest {
  const resolvedRoot = path.resolve(projectRoot);
  const requests = loadPendingApprovals(resolvedRoot);
  const req: ApprovalRequest = {
    id: 'appr-' + crypto.randomUUID(),
    projectRoot: resolvedRoot,
    tool,
    args,
    client: client || 'unknown',
    timestamp: new Date().toISOString(),
    status: 'pending',
  };
  requests.push(req);
  savePendingApprovals(resolvedRoot, requests);
  return req;
}

export function resolveApprovalRequest(projectRoot: string, requestId: string, decision: 'approved' | 'denied', decidedBy: string, resolverClient: string): ApprovalRequest | null {
  if (!projectRoot) {
    throw new Error('not_allowed: Project root required for approval resolution (fail closed)');
  }
  const resolvedRoot = path.resolve(projectRoot);
  const config = loadApprovalConfig(resolvedRoot);
  const requests = loadPendingApprovals(resolvedRoot);
  const req = requests.find(r => r.id === requestId);
  if (!req) return null;

  if (req.status !== 'pending') {
    throw new Error(`approval_error: Request ${requestId} is already in terminal state '${req.status}' and cannot be re-resolved`);
  }

  const rule = config.rules.find(r => r.tool === req.tool);
  const allowedApprovers = rule?.approvers || config.approvers;

  if (!allowedApprovers || !Array.isArray(allowedApprovers) || allowedApprovers.length === 0) {
    throw new Error('not_allowed: Approver allowlist is missing or empty (fail closed)');
  }

  const approverId = decidedBy || '';
  if (!allowedApprovers.includes(approverId)) {
    throw new Error(`not_allowed: Approver '${approverId}' is not authorized by the allowlist`);
  }

  if (req.client && req.client === approverId) {
    throw new Error(`not_allowed: Client '${approverId}' cannot approve its own request (self-approval prohibited)`);
  }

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
