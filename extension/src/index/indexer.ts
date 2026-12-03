import * as fs from 'node:fs';
import * as path from 'node:path';
import { IndexStore, computeHash, detectLanguage, parseFileContent, FileIndexEntry } from './store.js';
import { GitignoreMatcher } from '../workspace/ignore.js';

export class Indexer {
  private store: IndexStore;
  private projectRoot: string;
  private ignoreMatcher: GitignoreMatcher;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.store = new IndexStore(projectRoot);
    this.ignoreMatcher = new GitignoreMatcher(projectRoot);
  }

  getStore(): IndexStore {
    return this.store;
  }

  /**
  * Full index build. Walks project files respecting ignore rules,
  * processes in batches yielding to event loop for responsiveness.
  */
  async buildFullIndex(): Promise<void> {
    const filesToProcess: string[] = [];

    const walk = (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        const relPath = path.relative(this.projectRoot, fullPath).replace(/\\/g, '/');

        if (this.ignoreMatcher.ignores(relPath, entry.isDirectory())) {
          continue;
        }

        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile()) {
          filesToProcess.push(relPath);
        }
      }
    };

    walk(this.projectRoot);

    // Process in batches of 50 files yielding to event loop
    const batchSize = 50;
    for (let i = 0; i < filesToProcess.length; i += batchSize) {
      const batch = filesToProcess.slice(i, i + batchSize);
      for (const relPath of batch) {
        await this.indexFile(relPath);
      }
      // Yield to event loop
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    this.store.save();
  }

  async indexFile(relPath: string): Promise<void> {
    const fullPath = path.join(this.projectRoot, relPath);
    try {
      if (!fs.existsSync(fullPath)) {
        this.store.remove(relPath);
        return;
      }

      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size > 1_048_576) {
        return; // skip non-files or files over 1MB
      }

      // Check binary (NUL byte in first 8KB)
      const fd = fs.openSync(fullPath, 'r');
      const buffer = Buffer.alloc(8192);
      const bytesRead = fs.readSync(fd, buffer, 0, 8192, 0);
      fs.closeSync(fd);

      let isBinary = false;
      for (let j = 0; j < bytesRead; j++) {
        if (buffer[j] === 0) {
          isBinary = true;
          break;
        }
      }
      if (isBinary) return;

      const content = fs.readFileSync(fullPath, 'utf-8');
      const hash = computeHash(content);

      // Check cache in store
      const cached = this.store.get(relPath);
      if (cached && cached.hash === hash) {
        return; // unchanged
      }

      const lang = detectLanguage(relPath);
      const lines = content.split('\n').length;
      const parsed = parseFileContent(content, lang);

      const entry: FileIndexEntry = {
        hash,
        lang,
        lines,
        symbols: parsed.symbols,
        imports: parsed.imports,
        todos: parsed.todos,
      };

      this.store.set(relPath, entry);
    } catch {
      // ignore read errors
    }
  }

  async updateFile(relPath: string): Promise<void> {
    await this.indexFile(relPath);
    this.store.save();
  }

  removeFile(relPath: string): void {
    this.store.remove(relPath);
    this.store.save();
  }
}
