import { createHash } from 'node:crypto';

interface ParsedRoot {
  /** '' (relative/POSIX), '//' (UNC), or 'c:/' (Windows drive). */
  prefix: string;
  absolute: boolean;
  segments: string[];
}

function parseRoot(rawPath: string): ParsedRoot {
  // Backslashes become forward slashes first so every flavour uses one grammar.
  const slashed = rawPath.replace(/\\/g, '/');

  // UNC (`\\server\share` -> `//server/share`) must be detected before any
  // separator collapsing, otherwise the double-slash prefix is lost.
  const isUnc = slashed.startsWith('//');
  const hasWindowsDrive = /^[A-Za-z]:/.test(slashed);
  const lower = isUnc || hasWindowsDrive ? slashed.toLowerCase() : slashed;

  let prefix = '';
  let rest: string;
  let absolute: boolean;

  if (isUnc) {
    prefix = '//';
    absolute = true;
    rest = lower.slice(2).replace(/^\/+/, '');
  } else if (hasWindowsDrive) {
    const drive = lower.slice(0, 2);
    const after = lower.slice(2);
    if (after.startsWith('/')) {
      prefix = `${drive}/`;
      absolute = true;
      rest = after.replace(/^\/+/, '');
    } else {
      // Drive-relative (e.g. `c:repo`): keep the drive marker, stay relative.
      prefix = drive;
      absolute = false;
      rest = after;
    }
  } else if (lower.startsWith('/')) {
    absolute = true;
    rest = lower.replace(/^\/+/, '');
  } else {
    absolute = false;
    rest = lower;
  }

  const segments: string[] = [];
  // `..` may never climb above the root: POSIX `/` has no floor, a Windows drive
  // has no floor, and a UNC share root is `server/share` (two pinned segments).
  const floor = isUnc ? 2 : 0;
  for (const seg of rest.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (segments.length > floor && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else if (!absolute) {
        segments.push('..');
      }
      continue;
    }
    segments.push(seg);
  }

  return { prefix, absolute, segments };
}

/**
 * Lexically normalize a workspace root so the extension and the relay agree on
 * the same string representation. This does not touch the filesystem (the
 * Cloudflare adapter cannot), so it is safe on every runtime.
 *
 * - backslashes become forward slashes
 * - duplicate separators and `.`/`..` segments are collapsed
 * - trailing separators are removed (except for filesystem roots)
 * - Windows drive letters and UNC paths are lowercased (Windows paths are
 *   case-insensitive, so `C:\Repo` and `c:\repo` are the same workspace)
 * - UNC paths keep their double-slash prefix (`//server/share`) so they can
 *   never collide with an ordinary POSIX absolute path (`/server/share`)
 * - Windows drive roots stay as `c:/`, POSIX root stays `/`
 */
export function normalizeWorkspaceRootPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new Error('Workspace root path must be a non-empty string');
  }

  const { prefix, absolute, segments } = parseRoot(rawPath);
  const body = segments.join('/');

  if (prefix === '//') {
    // UNC: always keep the double-slash prefix, even for a bare share root.
    return `//${body}`;
  }
  if (prefix.endsWith('/')) {
    // Windows drive: `c:/` for the root, `c:/repo` otherwise.
    return body ? `${prefix}${body}` : prefix;
  }
  if (prefix) {
    // Drive-relative path such as `c:repo`.
    return body ? `${prefix}${body}` : `${prefix}.`;
  }
  if (absolute) {
    return body ? `/${body}` : '/';
  }
  return body || '.';
}

/** True when two raw roots normalize to the identical canonical form. */
export function isSameCanonicalRoot(a: string, b: string): boolean {
  try {
    return normalizeWorkspaceRootPath(a) === normalizeWorkspaceRootPath(b);
  } catch {
    return false;
  }
}

/**
 * Stable workspace identity derived solely from the normalized canonical root.
 * Independent of array index, folder display name, focus order or window order.
 */
export function deriveWorkspaceIdFromCanonicalRoot(canonicalRoot: string): string {
  if (typeof canonicalRoot !== 'string' || canonicalRoot.trim() === '') {
    throw new Error('Canonical workspace root must be a non-empty string');
  }
  const hash = createHash('sha256').update(canonicalRoot).digest('hex').substring(0, 16);
  return `ws-${hash}`;
}
