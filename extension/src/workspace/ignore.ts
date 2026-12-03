import * as fs from 'node:fs';
import * as path from 'node:path';

export interface IgnoreMatcher {
  ignores(relPath: string, isDirectory: boolean): boolean;
}

const BUILTIN_EXCLUDES = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.venv',
  '__pycache__',
  '.codebridge',
  '.planner',
]);

interface Rule {
  pattern: string;
  negate: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

export class GitignoreMatcher implements IgnoreMatcher {
  private rules: Rule[] = [];
  private rootPath: string;

  constructor(rootPath: string) {
    this.rootPath = path.resolve(rootPath);
    this.loadRules(this.rootPath);
  }

  private loadRules(dir: string, relDir: string = ''): void {
    const gitignorePath = path.join(dir, '.gitignore');
    if (fs.existsSync(gitignorePath)) {
      try {
        const content = fs.readFileSync(gitignorePath, 'utf8');
        const lines = content.split(/\r?\n/);
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) {
            continue;
          }
          this.parseRule(trimmed, relDir);
        }
      } catch {
        // ignore read error
      }
    }
  }

  private parseRule(patternStr: string, relDir: string): void {
    let pattern = patternStr;
    let negate = false;
    if (pattern.startsWith('!')) {
      negate = true;
      pattern = pattern.substring(1);
    }

    let dirOnly = false;
    if (pattern.endsWith('/')) {
      dirOnly = true;
      pattern = pattern.slice(0, -1);
    }

    let anchored = false;
    if (pattern.startsWith('/')) {
      anchored = true;
      pattern = pattern.substring(1);
    } else if (pattern.includes('/')) {
      anchored = true;
    }

    if (relDir) {
      pattern = path.posix.join(relDir, pattern);
      anchored = true;
    }

    // Convert gitignore pattern to regex
    const regex = this.patternToRegex(pattern, anchored);
    this.rules.push({
      pattern: patternStr,
      negate,
      dirOnly,
      anchored,
      regex,
    });
  }

  private patternToRegex(pattern: string, anchored: boolean): RegExp {
    let p = pattern;
    // Escape regex special chars except * and ?
    p = p.replace(/([.+^$()|[\]{}]|\\[\\-])/g, '\\$1');

    // Handle **
    // Replace **/ with optional directory prefix, and /** with optional suffix
    p = p.replace(/\*\*\/+/g, '((?:.*/)?');
    p = p.replace(/\/\*\*/g, '(?:/.*)?');
    p = p.replace(/\*\*/g, '.*');

    // Handle * and ?
    p = p.replace(/\*/g, '[^/]*');
    p = p.replace(/\?/g, '[^/]');

    if (anchored) {
      p = '^' + p;
    } else {
      p = '(?:^|/)' + p;
    }

    p = p + '(?:$|/)';
    return new RegExp(p);
  }

  public ignores(relPath: string, isDirectory: boolean): boolean {
    const normalized = relPath.split(path.sep).join('/');
    const segments = normalized.split('/');
    for (const seg of segments) {
      if (BUILTIN_EXCLUDES.has(seg)) {
        return true;
      }
    }

    let ignored = false;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDirectory) {
        // If rule is directory-only but target is file, check if it matches parent dir
        // Or if regex matches directory prefix
      }
      if (rule.regex.test(normalized)) {
        if (!rule.dirOnly || isDirectory || rule.regex.test(normalized + '/')) {
          ignored = !rule.negate;
        }
      }
    }

    return ignored;
  }
}
