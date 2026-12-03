import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { SymbolDef, TodoItem } from './parsers/ts.js';
import { parseTS } from './parsers/ts.js';
import { parsePython } from './parsers/python.js';
import { parseGeneric } from './parsers/generic.js';

export interface FileIndexEntry {
  hash: string;
  lang: string;
  lines: number;
  symbols: SymbolDef[];
  imports: string[];
  todos: TodoItem[];
}

export interface CodeIndex {
  files: Record<string, FileIndexEntry>;
}

export function computeHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 12);
}

export function detectLanguage(filePath: string): 'ts' | 'python' | 'generic' {
  const ext = path.extname(filePath).toLowerCase();
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    return 'ts';
  }
  if (['.py', '.pyw'].includes(ext)) {
    return 'python';
  }
  return 'generic';
}

export function parseFileContent(content: string, lang: 'ts' | 'python' | 'generic') {
  if (lang === 'ts') return parseTS(content);
  if (lang === 'python') return parsePython(content);
  return parseGeneric(content);
}

export class IndexStore {
  private index: CodeIndex = { files: {} };
  private indexPath: string;

  constructor(projectRoot: string) {
    const codebridgeDir = path.join(projectRoot, '.codebridge');
    if (!fs.existsSync(codebridgeDir)) {
      try {
        fs.mkdirSync(codebridgeDir, { recursive: true });
      } catch {}
    }
    this.indexPath = path.join(codebridgeDir, 'index.json');
    this.load();
  }

  load(): void {
    try {
      if (fs.existsSync(this.indexPath)) {
        const data = fs.readFileSync(this.indexPath, 'utf-8');
        const parsed = JSON.parse(data);
        if (parsed && typeof parsed.files === 'object') {
          this.index = parsed;
        }
      }
    } catch {
      this.index = { files: {} };
    }
  }

  save(): void {
    try {
      fs.writeFileSync(this.indexPath, JSON.stringify(this.index, null, 2), 'utf-8');
    } catch {}
  }

  get(relPath: string): FileIndexEntry | undefined {
    return this.index.files[relPath];
  }

  set(relPath: string, entry: FileIndexEntry): void {
    this.index.files[relPath] = entry;
  }

  remove(relPath: string): void {
    delete this.index.files[relPath];
  }

  getAll(): Record<string, FileIndexEntry> {
    return this.index.files;
  }

  clear(): void {
    this.index = { files: {} };
    try {
      if (fs.existsSync(this.indexPath)) {
        fs.unlinkSync(this.indexPath);
      }
    } catch {}
  }
}
