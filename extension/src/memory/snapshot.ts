import * as fs from 'node:fs';
import * as path from 'node:path';

export interface SnapshotData {
  at: string;
  files: Record<string, string>; // path -> hash
}

export function getSnapshotPath(projectRoot: string): string {
  return path.join(projectRoot, '.codebridge', 'snapshot.json');
}

export function loadSnapshot(projectRoot: string): SnapshotData | null {
  try {
    const p = getSnapshotPath(projectRoot);
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf-8');
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object' && parsed.files) {
        return parsed as SnapshotData;
      }
    }
  } catch {}
  return null;
}

export function saveSnapshot(projectRoot: string, files: Record<string, string>): void {
  try {
    const codebridgeDir = path.join(projectRoot, '.codebridge');
    if (!fs.existsSync(codebridgeDir)) {
      fs.mkdirSync(codebridgeDir, { recursive: true });
    }
    const p = getSnapshotPath(projectRoot);
    const data: SnapshotData = {
      at: new Date().toISOString(),
      files,
    };
    fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf-8');
  } catch {}
}

export interface ChangesResult {
  added: string[];
  edited: string[];
  deleted: string[];
}

export function changesSince(projectRoot: string, currentFiles: Record<string, { hash: string }>): ChangesResult {
  const snapshot = loadSnapshot(projectRoot);
  const snapshotFiles = snapshot ? snapshot.files : {};

  const added: string[] = [];
  const edited: string[] = [];
  const deleted: string[] = [];

  const currentPaths = new Set(Object.keys(currentFiles));
  const snapshotPaths = new Set(Object.keys(snapshotFiles));

  for (const p of currentPaths) {
    if (!snapshotPaths.has(p)) {
      added.push(p);
    } else {
      const snapHash = snapshotFiles[p];
      const currHash = currentFiles[p]?.hash;
      if (snapHash !== currHash) {
        edited.push(p);
      }
    }
  }

  for (const p of snapshotPaths) {
    if (!currentPaths.has(p)) {
      deleted.push(p);
    }
  }

  return { added, edited, deleted };
}
