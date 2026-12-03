import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { GitignoreMatcher } from './ignore.js';

export interface ProjectInfo {
  id: string;
  name: string;
  rootPath: string;
  fileCount: number;
  lastChange: string;
}

export function getEnabledProjects(): ProjectInfo[] {
  const workspaceFolders = vscode.workspace.workspaceFolders || [];
  const config = vscode.workspace.getConfiguration('codebridge');
  const enabledNames = config.get<string[]>('projects') || [];

  const projects: ProjectInfo[] = [];

  for (let i = 0; i < workspaceFolders.length; i++) {
    const folder = workspaceFolders[i]!;
    if (enabledNames.length > 0 && !enabledNames.includes(folder.name)) {
      continue;
    }

    const rootPath = folder.uri.fsPath;
    const hash = crypto.createHash('sha256').update(rootPath).digest('hex').substring(0, 6);
    const slug = folder.name.toLowerCase().replace(/[^a-z0-9-_]/g, '-');
    const id = `proj-${i}-${slug}-${hash}`;

    // Count files and find latest modification time
    let fileCount = 0;
    let latestMtime = 0;
    const matcher = new GitignoreMatcher(rootPath);

    const walk = (dir: string, rel: string = '') => {
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const relPath = rel ? path.join(rel, entry.name) : entry.name;
          const fullPath = path.join(dir, entry.name);
          if (matcher.ignores(relPath, entry.isDirectory())) {
            continue;
          }
          if (entry.isDirectory()) {
            walk(fullPath, relPath);
          } else if (entry.isFile()) {
            fileCount++;
            try {
              const stat = fs.statSync(fullPath);
              if (stat.mtimeMs > latestMtime) {
                latestMtime = stat.mtimeMs;
              }
            } catch {
              // ignore stat error
            }
          }
        }
      } catch {
        // ignore read error
      }
    };

    walk(rootPath);

    const lastChange = latestMtime > 0 ? new Date(latestMtime).toISOString() : new Date().toISOString();

    projects.push({
      id,
      name: folder.name,
      rootPath,
      fileCount,
      lastChange,
    });
  }

  return projects;
}
