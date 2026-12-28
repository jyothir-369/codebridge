import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { SymbolDef, TodoItem } from './parsers/ts.js';
import { parseTS } from './parsers/ts.js';
import { parsePython } from './parsers/python.js';
import { parseGeneric } from './parsers/generic.js';

export const INDEX_FORMAT_VERSION = 2;
export const CURRENT_PARSER_VERSION = 1;
export const TOOL_VERSION = 'codebridge@1.0.0';

export interface IndexMetadata {
  formatVersion: number;
  parserVersion: number;
  projectRootHash: string;
  indexedAt: number;
  toolVersion: string;
  fileCount: number;
  dependencyHashes?: Record<string, string>;
  repoVersionHashes?: Record<string, string>;
  contextFingerprint?: string;
}

export interface FileIndexEntry {
  hash: string;
  lang: string;
  lines: number;
  symbols: SymbolDef[];
  imports: string[];
  todos: TodoItem[];
  /** Timestamp for this file's most recent successful parse. */
  indexedAt?: number;
  resolvedImports?: string[];
  parserVersion?: number;
}

/**
 * Snapshot metadata describes the whole repository. Per-file parse times are
 * stored on FileIndexEntry.indexedAt so they remain distinct from indexedAt.
 */
export interface CodeIndex extends Partial<IndexMetadata> {
  files: Record<string, FileIndexEntry>;
}

export function computeHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 12);
}

/**
 * Compute a dependency-aware hash for a file.
 * The hash includes both the file content AND the sorted resolved import paths.
 * This ensures the hash changes when either the content OR any dependency changes.
 *
 * @param content - The file source code content (already hashed)
 * @param resolvedImports - The resolved (canonical) import paths
 * @returns A 16-character hex hash sensitive to both content and dependencies
 */
export function computeDependencyAwareHash(content: string, resolvedImports: ReadonlyArray<string>): string {
  const importSummary = resolvedImports.slice(0).sort().join('|');
  return createHash('sha256').update(content + '|' + importSummary).digest('hex').slice(0, 16);
}

/**
 * Compute recursive dependency-aware hashes that propagate transitive dependency changes
 * across the dependency graph.
 */
export function computeRecursiveDependencyHashes(
  files: Record<string, FileIndexEntry>,
  fileHashes?: Record<string, string>,
  parserVersion: number = CURRENT_PARSER_VERSION
): Record<string, string> {
  const paths = Object.keys(files).sort();
  const activePaths = new Set(paths.filter(relPath =>
    (files[relPath]!.parserVersion ?? CURRENT_PARSER_VERSION) === parserVersion
  ));
  const dependencies = new Map<string, string[]>();
  for (const relPath of paths) {
    const entry = files[relPath]!;
    dependencies.set(relPath, [...(entry.resolvedImports || entry.imports || [])].sort());
  }

  // Collapse cycles into strongly connected components before hashing. This
  // avoids traversal-order-dependent cycle cutoffs while retaining transitive
  // invalidation through the resulting acyclic component graph.
  const components: string[][] = [];
  const componentByPath = new Map<string, number>();
  const indexes = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  let nextIndex = 0;

  const visit = (relPath: string): void => {
    indexes.set(relPath, nextIndex);
    lowlinks.set(relPath, nextIndex++);
    stack.push(relPath);
    onStack.add(relPath);

    for (const dependency of dependencies.get(relPath) || []) {
      if (!activePaths.has(dependency)) continue;
      if (!indexes.has(dependency)) {
        visit(dependency);
        lowlinks.set(relPath, Math.min(lowlinks.get(relPath)!, lowlinks.get(dependency)!));
      } else if (onStack.has(dependency)) {
        lowlinks.set(relPath, Math.min(lowlinks.get(relPath)!, indexes.get(dependency)!));
      }
    }

    if (lowlinks.get(relPath) !== indexes.get(relPath)) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== relPath);
    component.sort();
    const componentId = components.length;
    components.push(component);
    for (const path of component) componentByPath.set(path, componentId);
  };

  for (const relPath of paths) {
    if (activePaths.has(relPath) && !indexes.has(relPath)) visit(relPath);
  }

  const componentHashes = new Map<number, string>();
  const hashComponent = (componentId: number): string => {
    const cached = componentHashes.get(componentId);
    if (cached) return cached;

    const members = components[componentId]!;
    const memberSet = new Set(members);
    const memberSummary = members.map(relPath => `${relPath}:${fileHashes?.[relPath] || files[relPath]!.hash}`);
    const externalEdges: string[] = [];
    for (const relPath of members) {
      for (const dependency of dependencies.get(relPath) || []) {
        if (memberSet.has(dependency)) continue;
        const dependencyComponent = componentByPath.get(dependency);
        const dependencyEntry = files[dependency];
        const dependencyHash = dependencyComponent === undefined
          ? (dependencyEntry ? fileHashes?.[dependency] || dependencyEntry.hash : dependency)
          : hashComponent(dependencyComponent);
        externalEdges.push(`${relPath}->${dependency}:${dependencyHash}`);
      }
    }
    const hash = createHash('sha256')
      .update(`${memberSummary.join('|')}|${externalEdges.sort().join('|')}`)
      .digest('hex')
      .slice(0, 16);
    componentHashes.set(componentId, hash);
    return hash;
  };

  const result: Record<string, string> = {};
  for (const relPath of paths) {
    const entry = files[relPath]!;
    const contentHash = fileHashes?.[relPath] || entry.hash;
    const componentId = componentByPath.get(relPath);
    result[relPath] = componentId === undefined
      ? contentHash
      : createHash('sha256').update(`${relPath}:${contentHash}:${hashComponent(componentId)}`).digest('hex').slice(0, 16);
  }
  return result;
}

export function resolveFileImports(
  relPath: string,
  imports: string[],
  allFiles: Record<string, FileIndexEntry>,
  projectRoot: string
): string[] {
  const fileDir = path.dirname(relPath);
  const resolvedSet = new Set<string>();

  const pathAliases: Array<{ prefix: string; targets: string[] }> = [];
  let baseUrl = '.';
  try {
    const tsconfigPath = path.join(projectRoot, 'tsconfig.json');
    if (fs.existsSync(tsconfigPath)) {
      const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf-8'));
      if (tsconfig?.compilerOptions?.baseUrl) {
        baseUrl = String(tsconfig.compilerOptions.baseUrl);
      }
      const paths = tsconfig?.compilerOptions?.paths;
      if (paths && typeof paths === 'object') {
        for (const [alias, targets] of Object.entries(paths)) {
          if (Array.isArray(targets)) {
            const prefix = alias.replace(/\*$/, '');
            const cleanTargets = targets.map(t => String(t).replace(/\*$/, ''));
            pathAliases.push({ prefix, targets: cleanTargets });
          }
        }
      }
    }
  } catch {}

  for (const imp of imports) {
    let resolvedAlias = false;
    for (const { prefix, targets } of pathAliases) {
      if (imp.startsWith(prefix)) {
        const suffix = imp.slice(prefix.length);
        for (const target of targets) {
          const candidateBase = path.join(baseUrl, target, suffix).replace(/\\/g, '/');
          const possibleExtensions = ['', '.ts', '.tsx', '.js', '.jsx', '.py', '/index.ts', '/index.js'];
          for (const ext of possibleExtensions) {
            const candidate = candidateBase + ext;
            if (allFiles[candidate]) {
              resolvedSet.add(candidate);
              resolvedAlias = true;
              break;
            }
          }
          if (resolvedAlias) break;
        }
      }
      if (resolvedAlias) break;
    }
    if (resolvedAlias) continue;

    if (imp.startsWith('.')) {
      let dotCount = 0;
      while (dotCount < imp.length && imp[dotCount] === '.') {
        dotCount++;
      }
      if (dotCount === imp.length) {
        resolvedSet.add(fileDir);
      } else {
        const remaining = imp.slice(dotCount);
        const cleanImp = remaining.replace(/^\/+/, '').replace(/(\.js|\.ts|\.tsx|\.jsx|\.py)?$/, '');
        const subPath = cleanImp.replace(/\./g, '/');

        let targetDir = fileDir;
        for (let d = 1; d < dotCount; d++) {
          targetDir = path.dirname(targetDir);
        }

        const candidateBase = path.join(targetDir, subPath).replace(/\\/g, '/').replace(/^\.\//, '');
        const possibleExtensions = ['', '.ts', '.tsx', '.js', '.jsx', '.py', '/index.ts', '/index.js', '/__init__.py'];
        let matched = false;

        for (const ext of possibleExtensions) {
          const candidate = candidateBase + ext;
          if (allFiles[candidate]) {
            resolvedSet.add(candidate);
            matched = true;
            break;
          }
        }

        if (!matched && allFiles[candidateBase]) {
          resolvedSet.add(candidateBase);
        }
      }
    } else {
      if (allFiles[imp]) {
        resolvedSet.add(imp);
      } else {
        const matchingFile = Object.keys(allFiles).find(f =>
          f === imp ||
          f.endsWith('/' + imp) ||
          f === imp + '.ts' ||
          f === imp + '.py' ||
          f.replace(/\.(ts|js|py)$/, '') === imp ||
          f.endsWith('/' + imp + '.py') ||
          f.endsWith('/' + imp + '.ts')
        );
        if (matchingFile) {
          resolvedSet.add(matchingFile);
        }
      }
    }
  }

  return Array.from(resolvedSet);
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
      const files = this.getAll();
      const fileHashes = Object.fromEntries(Object.entries(files).map(([p, e]) => [p, e.hash]));
      const parserVersion = this.getMetadata().parserVersion;
      this.index.repoVersionHashes = computeRecursiveDependencyHashes(files, fileHashes, parserVersion);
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
    const meta = this.getMetadata();
    this.index = {
      files: {},
      formatVersion: meta.formatVersion,
      parserVersion: meta.parserVersion,
      projectRootHash: meta.projectRootHash,
    };
    try {
      if (fs.existsSync(this.indexPath)) {
        fs.unlinkSync(this.indexPath);
      }
    } catch {}
  }

  setMetadata(metadata: Partial<IndexMetadata>): void {
    this.index = { ...this.index, ...metadata };
    this.save();
  }

  getMetadata(): IndexMetadata {
    return {
      formatVersion: (this.index as any).formatVersion ?? INDEX_FORMAT_VERSION,
      parserVersion: (this.index as any).parserVersion ?? CURRENT_PARSER_VERSION,
      projectRootHash: (this.index as any).projectRootHash ?? createHash('sha256').update(this.indexPath).digest('hex').slice(0, 12),
      indexedAt: (this.index as any).indexedAt ?? 0,
      toolVersion: (this.index as any).toolVersion ?? TOOL_VERSION,
      fileCount: (this.index as any).fileCount ?? Object.keys(this.index.files || {}).length,
      dependencyHashes: (this.index as any).dependencyHashes,
      repoVersionHashes: (this.index as any).repoVersionHashes,
      contextFingerprint: (this.index as any).contextFingerprint,
    };
  }

  isStaleEntry(relPath: string, currentHash: string, currentParserVersion: number): boolean {
    const entry = this.get(relPath);
    if (!entry) return true;
    if ((entry.parserVersion ?? CURRENT_PARSER_VERSION) !== currentParserVersion) return true;
    if (entry.hash !== currentHash) return true;
    return false;
  }

  invalidateCache(): void {
    const metadata = this.getMetadata();
    metadata.parserVersion = (metadata.parserVersion ?? CURRENT_PARSER_VERSION) + 1;
    metadata.indexedAt = 0;
    metadata.fileCount = 0;
    this.setMetadata(metadata);
  }

  validateFreshness(currentFileHashes: Record<string, string>): { fresh: boolean; reasons: string[] } {
    const reasons: string[] = [];
    const metadata = this.getMetadata();
    const parserVersion = metadata.parserVersion ?? CURRENT_PARSER_VERSION;

    for (const [relPath, currentHash] of Object.entries(currentFileHashes)) {
      const entry = this.get(relPath);
      if (!entry) {
        reasons.push(`missing indexed entry for ${relPath}`);
        continue;
      }
      if ((entry.parserVersion ?? CURRENT_PARSER_VERSION) !== parserVersion) {
        reasons.push(`parser version mismatch for ${relPath}: have ${entry.parserVersion ?? CURRENT_PARSER_VERSION}, expected ${parserVersion}`);
      }
      if (entry.hash !== currentHash) {
        reasons.push(`content changed for ${relPath}`);
      }
    }

    return { fresh: reasons.length === 0, reasons };
  }

  /**
   * Get dependency-aware hashes: each file's hash is sensitive to its own
   * content AND its resolved imports, so a dependency change invalidates
   * only the affected fingerprints.
   */
  getDependencyHashes(currentFileHashes: Record<string, string>, currentParserVersion: number = CURRENT_PARSER_VERSION): Record<string, string> {
    return computeRecursiveDependencyHashes(this.getAll(), currentFileHashes, currentParserVersion);
  }

  getRepoVersionHashes(currentFileHashes: Record<string, string>, currentParserVersion: number = CURRENT_PARSER_VERSION): Record<string, string> {
    return computeRecursiveDependencyHashes(this.getAll(), currentFileHashes, currentParserVersion);
  }
}
