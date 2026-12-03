import * as fs from 'node:fs';
import * as path from 'node:path';
import { GitignoreMatcher } from './ignore.js';
import { isBinaryFile } from './reader.js';

export interface SearchMatch {
  path: string;
  line: number;
  context: string;
}

export interface SearchResult {
  matches: SearchMatch[];
  totalMatches: number;
  hasMore: boolean;
  nextCursor?: string;
}

export function searchCode(
  rootPath: string,
  query: string,
  isRegex: boolean = false,
  globFilter?: string,
  limit: number = 200
): SearchResult {
  const matcher = new GitignoreMatcher(rootPath);
  const matches: SearchMatch[] = [];
  let regex: RegExp;

  try {
    if (isRegex) {
      regex = new RegExp(query, 'g');
    } else {
      // Escape special regex chars for literal search
      const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      regex = new RegExp(escaped, 'g');
    }
  } catch (err: any) {
    throw new Error(`bad_args: Invalid regex query: ${err.message}`);
  }

  const walk = (dir: string, rel: string = '') => {
    if (matches.length >= limit) return;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (matches.length >= limit) break;
        const relPath = rel ? path.join(rel, entry.name) : entry.name;
        const fullPath = path.join(dir, entry.name);

        if (matcher.ignores(relPath, entry.isDirectory())) {
          continue;
        }

        if (entry.isDirectory()) {
          walk(fullPath, relPath);
        } else if (entry.isFile()) {
          if (globFilter) {
            // Simple glob check (e.g. *.ts)
            const ext = path.extname(entry.name);
            if (globFilter.startsWith('*') && !entry.name.endsWith(globFilter.substring(1))) {
              continue;
            }
          }

          if (isBinaryFile(fullPath)) {
            continue;
          }

          try {
            const content = fs.readFileSync(fullPath, 'utf8');
            const lines = content.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (matches.length >= limit) break;
              const lineText = lines[i]!;
              regex.lastIndex = 0;
              if (regex.test(lineText)) {
                matches.push({
                  path: relPath.split(path.sep).join('/'),
                  line: i + 1,
                  context: lineText,
                });
              }
            }
          } catch {
            // ignore file read error
          }
        }
      }
    } catch {
      // ignore dir read error
    }
  };

  walk(rootPath);

  return {
    matches,
    totalMatches: matches.length,
    hasMore: matches.length >= limit,
  };
}
