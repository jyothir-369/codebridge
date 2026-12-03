import * as fs from 'node:fs';
import * as path from 'node:path';

export interface AuditEntry {
  time: string;
  tool: string;
  argsSummary: string;
  bytesReturned: number;
  redactedCount: number;
}

export function logAudit(rootPath: string, entry: AuditEntry): void {
  try {
    const codebridgeDir = path.join(rootPath, '.codebridge');
    if (!fs.existsSync(codebridgeDir)) {
      fs.mkdirSync(codebridgeDir, { recursive: true });
    }
    const auditPath = path.join(codebridgeDir, 'audit.jsonl');
    const line = JSON.stringify(entry) + '\n';
    fs.appendFileSync(auditPath, line, 'utf8');
  } catch {
    // ignore audit logging errors
  }
}
