import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeWorkspaceRootPath, deriveWorkspaceIdFromCanonicalRoot } from '@codebridge/shared';
import { GitignoreMatcher } from './ignore.js';

export interface ProjectInfo {
  id: string;
  name: string;
  rootPath: string;
  fileCount: number;
  lastChange: string;
}

const projectCache = new Map<string, { info: ProjectInfo; cachedAt: number }>();

/** OS-level canonical path: absolute, with symlink aliases resolved where supported. */
export function getResolvedWorkspaceRoot(rawPath: string): string {
  let resolved = path.resolve(rawPath);
  try {
    // Resolve symlink aliases to the real path where the OS supports it.
    resolved = fs.realpathSync(resolved);
  } catch {}
  return resolved;
}

/** Normalized canonical root shared by the extension and the relay. */
export function getCanonicalWorkspaceRoot(rawPath: string): string {
  return normalizeWorkspaceRootPath(getResolvedWorkspaceRoot(rawPath));
}

export function getWorkspaceId(rootPath: string): string {
  return deriveWorkspaceIdFromCanonicalRoot(getCanonicalWorkspaceRoot(rootPath));
}

export function getEnabledProjects(): ProjectInfo[] {
  const workspaceFolders = vscode.workspace.workspaceFolders || [];
  const config = vscode.workspace.getConfiguration('codebridge');
  const enabledNames = config.get<string[]>('projects') || [];

  const projects: ProjectInfo[] = [];

  for (const folder of workspaceFolders) {
    if (enabledNames.length > 0 && !enabledNames.includes(folder.name)) {
      continue;
    }

    // One canonical root drives the workspace ID, the advertised authorization
    // root and the filesystem scan. A symlink alias must never be advertised as
    // the authorization root while the ID was derived from the real path.
    const canonicalRoot = getCanonicalWorkspaceRoot(folder.uri.fsPath);
    const rootPath = getResolvedWorkspaceRoot(folder.uri.fsPath);

    const cached = projectCache.get(canonicalRoot);
    if (cached && Date.now() - cached.cachedAt < 5000) {
      projects.push({ ...cached.info, name: folder.name });
      continue;
    }

    const id = deriveWorkspaceIdFromCanonicalRoot(canonicalRoot);

    let fileCount = 0;
    let latestMtime = 0;
    const matcher = new GitignoreMatcher(rootPath);

    const walk = (dir: string, rel: string = '', depth = 0) => {
      if (depth > 5) return; // prevent deep traversal stalls
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const relPath = rel ? path.join(rel, entry.name) : entry.name;
          const fullPath = path.join(dir, entry.name);
          if (matcher.ignores(relPath, entry.isDirectory())) {
            continue;
          }
          if (entry.isDirectory()) {
            walk(fullPath, relPath, depth + 1);
          } else if (entry.isFile()) {
            fileCount++;
            if (fileCount > 500) return; // cap counted files for performance
            try {
              const stat = fs.statSync(fullPath);
              if (stat.mtimeMs > latestMtime) {
                latestMtime = stat.mtimeMs;
              }
            } catch {}
          }
        }
      } catch {}
    };

    walk(rootPath);

    const lastChange = latestMtime > 0 ? new Date(latestMtime).toISOString() : new Date().toISOString();

    const info: ProjectInfo = {
      id,
      name: folder.name,
      // Advertise the real (symlink-resolved) root, never a non-canonical alias.
      rootPath,
      fileCount,
      lastChange,
    };

    projectCache.set(canonicalRoot, { info, cachedAt: Date.now() });
    projects.push(info);
  }

  return projects;
}
