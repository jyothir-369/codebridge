import * as fs from 'node:fs';
import * as path from 'node:path';
import { IndexStore, computeHash, detectLanguage, parseFileContent, FileIndexEntry, CURRENT_PARSER_VERSION, resolveFileImports } from './store.js';
import { GitignoreMatcher } from '../workspace/ignore.js';

export class Indexer {
  private store: IndexStore;
  private projectRoot: string;
  private ignoreMatcher: GitignoreMatcher;

  constructor(projectRoot: string) {
    this.projectRoot = path.resolve(projectRoot);
    this.store = new IndexStore(this.projectRoot);
    this.ignoreMatcher = new GitignoreMatcher(this.projectRoot);
    if (!Indexer.instances.has(this.projectRoot)) {
      Indexer.instances.set(this.projectRoot, this);
    }
  }

  getStore(): IndexStore {
    return this.store;
  }

  /** Return whether a file can produce an index entry under indexFile's rules. */
  private isIndexableFile(relPath: string): boolean {
    const fullPath = path.join(this.projectRoot, relPath);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size > 1_048_576) return false;
      const fd = fs.openSync(fullPath, 'r');
      try {
        const buffer = Buffer.alloc(8192);
        const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
        return !buffer.subarray(0, bytesRead).includes(0);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  /** Discover paths with the same ignore rules as a full build. */
  private discoverFiles(indexableOnly = false): string[] {
    const files: string[] = [];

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
        if (this.ignoreMatcher.ignores(relPath, entry.isDirectory())) continue;
        if (entry.isDirectory()) walk(fullPath);
        else if (entry.isFile() && (!indexableOnly || this.isIndexableFile(relPath))) files.push(relPath);
      }
    };

    walk(this.projectRoot);
    return files;
  }

  static inFlightBuilds = new Map<string, Promise<void>>();

  buildFullIndex(): Promise<void> {
    const root = path.resolve(this.projectRoot);
    const existing = Indexer.inFlightBuilds.get(root);
    if (existing) {
      return existing;
    }

    let promise!: Promise<void>;
    promise = (async () => {
      try {
        const filesToProcess = this.discoverFiles();

        // A full scan is authoritative: discard entries for files no longer found
        // (including paths newly excluded by ignore rules) before resolving imports.
        const discoveredPaths = new Set(filesToProcess);
        for (const relPath of Object.keys(this.store.getAll())) {
          if (!discoveredPaths.has(relPath)) this.store.remove(relPath);
        }

        // Process in batches of 50 files yielding to event loop. Import resolution
        // happens once after every file is present, avoiding order-dependent edges.
        const batchSize = 50;
        for (let i = 0; i < filesToProcess.length; i += batchSize) {
          const batch = filesToProcess.slice(i, i + batchSize);
          for (const relPath of batch) {
            await (this as any).indexFile(relPath, false);
          }
          await new Promise(resolve => setTimeout(resolve, 0));
        }

        this.refreshResolvedImports();
        this.refreshIndexMetadata();
        this.store.save();
      } finally {
        if (Indexer.inFlightBuilds.get(root) === promise) {
          Indexer.inFlightBuilds.delete(root);
        }
      }
    })();

    Indexer.inFlightBuilds.set(root, promise);
    return promise;
  }

  /** Re-resolve every edge after a file-set or import-specifier change. */
  private refreshResolvedImports(): void {
    const allFiles = this.store.getAll();
    for (const [relPath, entry] of Object.entries(allFiles)) {
      entry.resolvedImports = resolveFileImports(relPath, entry.imports, allFiles, this.projectRoot);
    }
  }

  /** Keep repository-level snapshot metadata separate from per-file indexedAt. */
  private refreshIndexMetadata(): void {
    const metadata = this.store.getMetadata();
    this.store.setMetadata({
      ...metadata,
      indexedAt: Date.now(),
      fileCount: Object.keys(this.store.getAll()).length,
      projectRootHash: computeHash(this.projectRoot),
      parserVersion: CURRENT_PARSER_VERSION,
    });
  }

  async indexFile(relPath: string, refreshDependencies = true): Promise<void> {
    const normalizedPath = relPath.replace(/\\/g, '/');
    const fullPath = path.join(this.projectRoot, normalizedPath);
    let changed = false;
    try {
      if (this.ignoreMatcher.ignores(normalizedPath, false) || !fs.existsSync(fullPath)) {
        changed = this.store.get(normalizedPath) !== undefined;
        this.store.remove(normalizedPath);
      } else {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile() || stat.size > 1_048_576) {
          changed = this.store.get(normalizedPath) !== undefined;
          this.store.remove(normalizedPath);
        } else {
          // Check binary (NUL byte in first 8KB)
          const fd = fs.openSync(fullPath, 'r');
          const buffer = Buffer.alloc(8192);
          const bytesRead = fs.readSync(fd, buffer, 0, 8192, 0);
          fs.closeSync(fd);
          const isBinary = buffer.subarray(0, bytesRead).includes(0);

          if (isBinary) {
            changed = this.store.get(normalizedPath) !== undefined;
            this.store.remove(normalizedPath);
          } else {
            const content = fs.readFileSync(fullPath, 'utf-8');
            const hash = computeHash(content);
            const cached = this.store.get(normalizedPath);

            if (!cached || cached.hash !== hash || cached.parserVersion !== CURRENT_PARSER_VERSION) {
              const lang = detectLanguage(normalizedPath);
              const parsed = parseFileContent(content, lang);
              const entry: FileIndexEntry = {
                hash,
                lang,
                lines: content.split('\n').length,
                symbols: parsed.symbols,
                imports: parsed.imports,
                todos: parsed.todos,
                parserVersion: CURRENT_PARSER_VERSION,
                indexedAt: Date.now(),
              };
              this.store.set(normalizedPath, entry);
              changed = true;
            }
          }
        }
      }
    } catch {
      // Keep a last-known-good entry when a transient read error occurs.
    }

    if (refreshDependencies && changed) {
      this.refreshResolvedImports();
      this.refreshIndexMetadata();
    }
  }

  async updateFile(relPath: string): Promise<void> {
    await this.indexFile(relPath);
    this.store.save();
  }

  removeFile(relPath: string): void {
    this.store.remove(relPath.replace(/\\/g, '/'));
    this.refreshResolvedImports();
    this.refreshIndexMetadata();
    this.store.save();
  }

  // Bounded task-context cache and lifecycle
  static instances = new Map<string, Indexer>();
  static _debounceTimers = new Map<string, NodeJS.Timeout>();
  static _watchers = new Map<string, fs.FSWatcher>();
  static pendingChanges = new Map<string, Set<string>>();

  static get debounceTimers() {
    return Object.assign(Indexer._debounceTimers, {
      get length() { return Indexer._debounceTimers.size; }
    });
  }

  static get watchers() {
    return Object.assign(Indexer._watchers, {
      get length() { return Indexer._watchers.size; }
    });
  }

  get watcher(): fs.FSWatcher | null {
    return Indexer._watchers.get(this.projectRoot) || null;
  }

  get watchers(): any {
    return Indexer.watchers;
  }

  get debounceTimers(): any {
    return Indexer.debounceTimers;
  }

  get isWatching(): boolean {
    return (this as any)._isWatching ?? false;
  }

  set isWatching(val: boolean) {
    (this as any)._isWatching = val;
  }

  static getOrCreate(projectRoot: string): Indexer {
    const root = path.resolve(projectRoot);
    let instance = Indexer.instances.get(root);
    if (!instance) {
      instance = new Indexer(root);
      Indexer.instances.set(root, instance);
    }
    return instance;
  }

  startWatching(): void {
    Indexer.startWatching(this.projectRoot, this);
  }

  stopWatching(): void {
    Indexer.stopWatching(this.projectRoot);
  }

  startRecursiveFallbackWatch(root: string): void {
    Indexer.startWatching(root, this);
  }

  dispose(): void {
    Indexer.stopWatching(this.projectRoot);
    this.isWatching = false;
    (this as any)._disposeTimers?.forEach((t: NodeJS.Timeout) => clearTimeout(t));
    (this as any)._disposeTimers?.clear();
  }

  async ensureReady(): Promise<void> {
    const store = this.getStore();
    const entries = store.getAll();
    const metadata = store.getMetadata();
    const discoveredPaths = this.discoverFiles(true);

    const needsRebuild =
      metadata.parserVersion !== CURRENT_PARSER_VERSION ||
      Object.values(entries).some(entry => entry.parserVersion !== CURRENT_PARSER_VERSION) ||
      discoveredPaths.length !== Object.keys(entries).length ||
      discoveredPaths.some(relPath => {
        const entry = entries[relPath];
        if (!entry) return true;
        try {
          const fullPath = path.join(this.projectRoot, relPath);
          return computeHash(fs.readFileSync(fullPath, 'utf-8')) !== entry.hash;
        } catch {
          return true;
        }
      });

    if (needsRebuild) await this.buildFullIndex();
    this.isWatching = true;
    Indexer.startWatching(this.projectRoot, this);
  }

  invalidateCache(): void {
    const store = this.getStore();
    const metadata = store.getMetadata();
    store.clear();
    store.setMetadata({
      ...metadata,
      parserVersion: (metadata.parserVersion ?? CURRENT_PARSER_VERSION) + 1,
      indexedAt: 0,
      fileCount: 0,
    });
    store.save();
  }

  async forceRefresh(): Promise<void> {
    this.invalidateCache();
    await this.buildFullIndex();
  }

  async recoverFullScan(): Promise<void> {
    await this.buildFullIndex();
  }

  static startWatching(projectRoot: string, instance?: Indexer): void {
    const root = path.resolve(projectRoot);
    Indexer.stopWatching(root);

    const watcherKey = root;
    if (Indexer._watchers.has(watcherKey)) return;

    const indexer = instance || Indexer.instances.get(root) || new Indexer(root);
    const debounceMs = 100;

    try {
      const ws = fs.watch(root, { recursive: true }, (eventType, filename) => {
        const targetRel = filename ? path.relative(root, path.join(root, filename)).replace(/\\/g, '/') : '';

        let pending = Indexer.pendingChanges.get(root);
        if (!pending) {
          pending = new Set<string>();
          Indexer.pendingChanges.set(root, pending);
        }
        if (targetRel) {
          pending.add(targetRel);
        }

        const existingTimer = Indexer._debounceTimers.get(watcherKey);
        if (existingTimer) {
          clearTimeout(existingTimer);
        }

        const timer = setTimeout(async () => {
          Indexer._debounceTimers.delete(watcherKey);
          const pathsToProcess = Indexer.pendingChanges.get(root);
          Indexer.pendingChanges.delete(root);

          try {
            if (!pathsToProcess || pathsToProcess.size === 0) {
              await indexer.recoverFullScan();
            } else {
              for (const p of pathsToProcess) {
                await indexer.updateFile(p);
              }
            }
          } catch {
            // Ignore watcher races; the next filesystem event retries indexing.
          }
        }, debounceMs);

        Indexer._debounceTimers.set(watcherKey, timer);
      });

      Indexer._watchers.set(watcherKey, ws);
      indexer.isWatching = true;
    } catch (e) {
      // ignore watch errors
    }
  }

  static stopWatching(projectRoot: string): void {
    const root = path.resolve(projectRoot);

    for (const [key, watcher] of Indexer._watchers.entries()) {
      if (key === root || key.endsWith(root) || root.endsWith(key) || path.resolve(key) === root) {
        try {
          watcher.close?.();
        } catch {}
        Indexer._watchers.delete(key);
      }
    }

    const debounceTimer = Indexer._debounceTimers.get(root);
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      Indexer._debounceTimers.delete(root);
    }
    for (const [key, timer] of Indexer._debounceTimers.entries()) {
      if (key === root || key.endsWith(root) || root.endsWith(key)) {
        clearTimeout(timer);
        Indexer._debounceTimers.delete(key);
      }
    }

    Indexer.pendingChanges.delete(root);

    const indexer = Indexer.instances.get(root);
    if (indexer) {
      indexer.isWatching = false;
    }
  }

  static disposeAll(): void {
    for (const [projectRoot, indexer] of Indexer.instances) {
      Indexer.stopWatching(projectRoot);
      indexer.dispose();
    }
    Indexer.instances.clear();
    Indexer._debounceTimers.clear();
    Indexer._watchers.clear();
    Indexer.inFlightBuilds.clear();
    Indexer.pendingChanges.clear();
  }
}
