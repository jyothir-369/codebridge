import * as fs from 'node:fs';
import * as path from 'node:path';
import { GitignoreMatcher } from './ignore.js';
import { isForbiddenFilename, redactText } from '../context/redact.js';

export function isBinaryFile(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, buffer, 0, 8192, 0);
    fs.closeSync(fd);

    for (let i = 0; i < bytesRead; i++) {
      if (buffer[i] === 0) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function validatePathContainment(rootPath: string, targetPath: string): string {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath);

  // Check if target is inside root
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`not_allowed: Path traversal outside project root is forbidden: ${targetPath}`);
  }

  // Check symlinks or realpath if exists
  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    if (fs.existsSync(resolvedTarget)) {
      const realTarget = fs.realpathSync(resolvedTarget);
      const realRel = path.relative(realRoot, realTarget);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Error(`not_allowed: Symlink escape outside project root is forbidden: ${targetPath}`);
      }
    }
  } catch (err: any) {
    if (err.message && err.message.startsWith('not_allowed')) {
      throw err;
    }
    // If target doesn't exist yet, check parent realpath
    const parentDir = path.dirname(resolvedTarget);
    if (fs.existsSync(parentDir)) {
      const realParent = fs.realpathSync(parentDir);
      const parentRel = path.relative(resolvedRoot, realParent);
      if (parentRel.startsWith('..') || path.isAbsolute(parentRel)) {
        throw new Error(`not_allowed: Path traversal outside project root is forbidden: ${targetPath}`);
      }
    }
  }

  return resolvedTarget;
}

export interface ReadFileResult {
  path: string;
  content?: string;
  error?: string;
  binary: boolean;
  size: number;
  redactedCount: number;
}

export function readProjectFile(rootPath: string, filePath: string): ReadFileResult {
  if (isForbiddenFilename(filePath)) {
    return {
      path: filePath,
      error: 'not_allowed: File access forbidden by security policy (sensitive file or credentials)',
      binary: false,
      size: 0,
      redactedCount: 0,
    };
  }

  let fullPath: string;
  try {
    fullPath = validatePathContainment(rootPath, filePath);
  } catch (err: any) {
    return {
      path: filePath,
      error: err.message,
      binary: false,
      size: 0,
      redactedCount: 0,
    };
  }

  if (!fs.existsSync(fullPath)) {
    return {
      path: filePath,
      error: 'not_found: File not found',
      binary: false,
      size: 0,
      redactedCount: 0,
    };
  }

  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) {
    return {
      path: filePath,
      error: 'not_found: Not a file',
      binary: false,
      size: stat.size,
      redactedCount: 0,
    };
  }

  if (stat.size > 1_048_576) {
    return {
      path: filePath,
      error: 'too_large: File exceeds 1 MB size limit',
      binary: false,
      size: stat.size,
      redactedCount: 0,
    };
  }

  if (isBinaryFile(fullPath)) {
    return {
      path: filePath,
      error: 'not_allowed: Binary file cannot be read as text',
      binary: true,
      size: stat.size,
      redactedCount: 0,
    };
  }

  try {
    const rawContent = fs.readFileSync(fullPath, 'utf8');
    const redacted = redactText(rawContent);
    return {
      path: filePath,
      content: redacted.text,
      binary: false,
      size: stat.size,
      redactedCount: redacted.redactedCount,
    };
  } catch (err: any) {
    return {
      path: filePath,
      error: `internal: ${err.message}`,
      binary: false,
      size: stat.size,
      redactedCount: 0,
    };
  }
}
