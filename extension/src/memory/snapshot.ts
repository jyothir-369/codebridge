import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { isForbiddenFilename } from '../context/redact.js';

export interface SnapshotData {
  version: number;
  at: string;
  files: Record<string, string>; // path -> hash
}

export function getSnapshotPath(projectRoot: string): string {
  return path.join(projectRoot, '.codebridge', 'snapshot.json');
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
    throw new Error(`persistence_error: Failed to persist snapshot file ${filePath}: ${err?.message || err}`);
  }
}

// SHA-256 hex hash validation: only accept 12 or 16 lowercase hex characters.
const SHA256_HEX_12_REGEX = /^[a-f0-9]{12}$/;
const SHA256_HEX_16_REGEX = /^[a-f0-9]{16}$/;

export function isValidSnapshotHash(hash: string): boolean {
  if (!hash || typeof hash !== 'string') return false;
  return SHA256_HEX_12_REGEX.test(hash) || SHA256_HEX_16_REGEX.test(hash);
}

// Adversarial path rejection BEFORE normalization
export function isAdversarialSnapshotPath(filePath: string): boolean {
  if (typeof filePath !== 'string' || filePath.length === 0) return true;
  if (filePath.startsWith('/') || filePath.startsWith('\\') || filePath.startsWith('//') || filePath.startsWith('\\\\')) return true;
  if (/^[a-zA-Z]:/.test(filePath)) return true;
  const segments = filePath.split(/[/\\]/);
  if (segments.includes('..') || segments.includes('.')) return true;
  return false;
}

// Strict calendar-valid ISO timestamp validation with timezone offset checks
export function isValidCalendarIso(at: string): boolean {
  if (typeof at !== 'string') return false;
  const match = at.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))?$/);
  if (!match) return false;
  const year = parseInt(match[1]!, 10);
  const month = parseInt(match[2]!, 10);
  const day = parseInt(match[3]!, 10);
  const hour = parseInt(match[4]!, 10);
  const minute = parseInt(match[5]!, 10);
  const second = parseInt(match[6]!, 10);
  const tz = match[7];

  if (month < 1 || month > 12) return false;
  if (hour < 0 || hour > 23) return false;
  if (minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;

  if (tz && tz !== 'Z') {
    const sign = tz[0];
    if (sign !== '+' && sign !== '-') return false;
    const tzH = parseInt(match[8]!, 10);
    const tzM = parseInt(match[9]!, 10);
    if (isNaN(tzH) || isNaN(tzM)) return false;
    if (tzH < 0 || tzH > 14 || tzM < 0 || tzM > 59) return false;
    if (tzH === 14 && tzM > 0) return false;
  }

  const isLeap = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
  const daysInMonths = [0, 31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > daysInMonths[month]!) return false;

  return !isNaN(Date.parse(at));
}

export function isValidSnapshotPath(filePath: string): boolean {
  if (isAdversarialSnapshotPath(filePath)) return false;
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return false;
  }
  return normalizeSnapshotPath(filePath) !== null && !isForbiddenFilename(filePath);
}

function normalizeSnapshotPath(filePath: string): string | null {
  if (isAdversarialSnapshotPath(filePath)) {
    return null;
  }

  let normalized = filePath.replace(/\\/g, '/');
  normalized = normalized.replace(/\/\//g, '/');

  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      return null;
    }
  }

  const posixNorm = path.posix.normalize(normalized);
  if (posixNorm.startsWith('..') || posixNorm.startsWith('/') || /^[a-zA-Z]:/.test(posixNorm)) {
    return null;
  }

  return posixNorm;
}

export function loadSnapshot(projectRoot: string): SnapshotData | null {
  const resolvedRoot = path.resolve(projectRoot);
  const p = getSnapshotPath(resolvedRoot);
  try {
    if (!fs.existsSync(p)) {
      return null;
    }

    const stat = fs.statSync(p);
    if (stat.size > 5 * 1024 * 1024) {
      throw new Error(`too_large: Snapshot file exceeds 5MB size limit`);
    }

    const content = fs.readFileSync(p, 'utf-8');
    const parsed = JSON.parse(content);

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid_snapshot: Snapshot must be a non-null object');
    }

    // Explicit version validation: require integer version 1 or 2
    const version = parsed.version;
    if (version === undefined || typeof version !== 'number' || !Number.isInteger(version) || (version !== 1 && version !== 2)) {
      throw new Error(`invalid_snapshot: Explicit valid integer version (1 or 2) required, got: ${version}`);
    }

    // Strictly validate calendar-valid ISO timestamp `at`
    if (
      typeof parsed.at !== 'string' ||
      !isValidCalendarIso(parsed.at)
    ) {
      throw new Error('invalid_snapshot: Snapshot missing or invalid calendar-valid ISO timestamp `at`');
    }

    if (!parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
      throw new Error('invalid_snapshot: Snapshot missing or invalid `files` map');
    }

    const files: Record<string, string> = {};
    for (const [filePath, hash] of Object.entries(parsed.files)) {
      // Adversarial traversal / absolute / UNC rejection before normalization
      if (isAdversarialSnapshotPath(filePath)) {
        throw new Error(`not_allowed: Adversarial traversal or absolute path rejected: ${filePath}`);
      }

      const normPath = normalizeSnapshotPath(filePath);
      if (!normPath || isForbiddenFilename(filePath)) {
        throw new Error(`not_allowed: Unsafe or forbidden snapshot path: ${filePath}`);
      }

      if (typeof filePath !== 'string' || typeof hash !== 'string' || !isValidSnapshotHash(hash)) {
        throw new Error('invalid_snapshot: Snapshot file keys and hash values must be valid strings matching hash format');
      }

      files[filePath] = hash;
    }

    return {
      version: version as (1 | 2),
      at: parsed.at,
      files,
    };
  } catch (err: any) {
    if (err.message && (err.message.startsWith('not_allowed') || err.message.startsWith('too_large') || err.message.startsWith('invalid_snapshot'))) {
      throw err;
    }
    throw new Error(`load_error: Failed to load snapshot from ${p}: ${err?.message || err}`);
  }
}

export function saveSnapshot(projectRoot: string, files: Record<string, string>): void {
  const resolvedRoot = path.resolve(projectRoot);
  const p = getSnapshotPath(resolvedRoot);

  for (const [filePath, hash] of Object.entries(files)) {
    if (!isValidSnapshotPath(filePath)) {
      throw new Error(`not_allowed: Unsafe or forbidden snapshot path: ${filePath}`);
    }
    if (typeof hash !== 'string' || !isValidSnapshotHash(hash)) {
      throw new Error(`invalid_snapshot: Invalid hash format for path ${filePath}`);
    }
  }

  const data: SnapshotData = {
    version: 2,
    at: new Date().toISOString(),
    files,
  };
  atomicWrite(p, JSON.stringify(data, null, 2));
}

export interface ChangesResult {
  added: string[];
  edited: string[];
  deleted: string[];
}

export function changesSince(projectRoot: string, currentFiles: Record<string, { hash: string }>): ChangesResult {
  const resolvedRoot = path.resolve(projectRoot);
  const snapshot = loadSnapshot(resolvedRoot);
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

export function createCheckpoint(projectRoot: string, currentFiles: Record<string, { hash: string }>): { snapshot: SnapshotData; changes: ChangesResult } {
  const resolvedRoot = path.resolve(projectRoot);
  const changes = changesSince(resolvedRoot, currentFiles);
  const fileHashes: Record<string, string> = {};
  for (const [p, info] of Object.entries(currentFiles)) {
    fileHashes[p] = info.hash;
  }
  saveSnapshot(resolvedRoot, fileHashes);
  const snapshot = loadSnapshot(resolvedRoot)!;
  return { snapshot, changes };
}
