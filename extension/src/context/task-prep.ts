import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { IndexStore, FileIndexEntry, computeDependencyAwareHash } from '../index/store.js';
import { findSymbol } from '../index/symbol-finder.js';
import type { SymbolDef } from '../index/parsers/ts.js';
import { buildDependencyGraph } from '../index/dependency-graph.js';
import { buildRepoMap } from '../map/repo-map.js';
import { loadMemoryNotes, searchMemoryNotes, MemoryNote } from '../memory/memory.js';
import { searchCode } from '../workspace/search.js';
import { readProjectFile } from '../workspace/reader.js';
import { enforceBudget, BudgetResult } from './budget.js';

const TASK_CONTEXT_CACHE_MAX = 64;
const taskContextCache = new Map<string, TaskContextPackage>();

/** Clear the process-local cache when a caller needs a fresh context lifecycle. */
export function clearTaskContextCache(): void {
  taskContextCache.clear();
}

export function getTaskContextCacheKey(
  rootPath: string,
  fingerprint: string,
  task: string,
  maxBytes: number | undefined,
  options: NormalizedTaskContextOptions
): string {
  return `${rootPath}::${fingerprint}::${task.trim().toLowerCase()}::${maxBytes ?? 0}::${JSON.stringify(options)}`;
}

function getTaskContextCache(key: string): TaskContextPackage | null {
  if (!taskContextCache.has(key)) return null;
  const pkg = taskContextCache.get(key)!;
  taskContextCache.delete(key);
  taskContextCache.set(key, pkg);
  return pkg;
}

function setTaskContextCache(key: string, pkg: TaskContextPackage): void {
  if (taskContextCache.has(key)) {
    taskContextCache.delete(key);
  } else if (taskContextCache.size >= TASK_CONTEXT_CACHE_MAX) {
    const oldestKey = taskContextCache.keys().next().value;
    if (oldestKey !== undefined) {
      taskContextCache.delete(oldestKey);
    }
  }
  taskContextCache.set(key, pkg);
}

export interface TaskContextRequest {
  task: string;
  project?: string;
  maxBytes?: number;
  options?: TaskContextOptions;
}

/** Options that affect the prepared context and must participate in its identity. */
export interface TaskContextOptions {
  maxRelevantFiles?: number;
  maxRelevantSymbols?: number;
  includeSnippets?: boolean;
  snippetLines?: number;
  repoMapDepth?: number;
}

export interface NormalizedTaskContextOptions {
  maxRelevantFiles: number;
  maxRelevantSymbols: number;
  includeSnippets: boolean;
  snippetLines: number;
  repoMapDepth: number;
}

export function normalizeTaskContextOptions(options: TaskContextOptions = {}): NormalizedTaskContextOptions {
  return {
    maxRelevantFiles: Math.max(1, Math.floor(options.maxRelevantFiles ?? 15)),
    maxRelevantSymbols: Math.max(1, Math.floor(options.maxRelevantSymbols ?? 30)),
    includeSnippets: options.includeSnippets ?? true,
    snippetLines: Math.max(1, Math.floor(options.snippetLines ?? 15)),
    repoMapDepth: Math.max(0, Math.floor(options.repoMapDepth ?? 1)),
  };
}

export interface TaskContextPackage {
  task: string;
  /** Stable identity for the indexed state and effective context options. */
  contextFingerprint?: string;
  /** Normalized options that produced this package. */
  options?: NormalizedTaskContextOptions;
  status: 'success' | 'ambiguous' | 'degraded';
  relevantFiles: Array<{
    path: string;
    lang: string;
    lines: number;
    matchingSymbols: string[];
    relevanceScore: number;
    snippet?: string;
  }>;
  relevantSymbols: Array<{
    name: string;
    kind: string;
    path: string;
    line: number;
    signature: string;
  }>;
  relevantDecisions: MemoryNote[];
  openQuestions: MemoryNote[];
  architectureSummary: {
    stack: string[];
    coreHubs: string[];
    relevantDependencies: string[];
  };
  unresolvedQuestions: string[];
  warnings: string[];
  budgetStatus: {
    bytes: number;
    truncated: boolean;
  };
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'to', 'in', 'and', 'for', 'with', 'implement',
  'fix', 'add', 'update', 'refactor', 'remove', 'check', 'of', 'on', 'at',
  'by', 'from', 'as', 'it', 'that', 'this', 'be', 'are', 'was', 'were',
  'will', 'can', 'has', 'have', 'do', 'does', 'did', 'or', 'not', 'but',
  'if', 'so', 'out', 'up', 'about', 'into', 'than', 'then', 'so', 'no',
  'too', 'very', 'just', 'where', 'when', 'why', 'how', 'all', 'any',
  'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'than',
  'too', 'until', 'while', 'you', 'your', 'yours', 'yourself', 'yourselves'
]);

export function extractTaskKeywords(task: string): string[] {
  if (!task || typeof task !== 'string') return [];
  // Normalize source filenames such as indexer.ts into useful tokens (indexer, ts)
  // while preserving meaningful technical terms such as websocket and authentication.
  const normalizedTask = task.replace(/([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]+)/g, '$1 $2');
  const rawTokens = normalizedTask
    .replace(/[^\w\s\.\-\/]/g, ' ')
    .split(/[\s\.\-\/]+/)
    .map(t => t.trim().toLowerCase())
    .filter(t => t.length > 1 && !STOP_WORDS.has(t));
  return Array.from(new Set(rawTokens));
}

export function prepareTaskContext(
  rootPath: string,
  store: IndexStore,
  task: string,
  maxBytes?: number,
  options: TaskContextOptions = {}
): TaskContextPackage {
  const warnings: string[] = [];
  const unresolvedQuestions: string[] = [];
  const normalizedOptions = normalizeTaskContextOptions(options);

  const trimmedTask = task ? task.trim() : '';
  if (!trimmedTask) {
    const emptyPkg: TaskContextPackage = {
      task: '',
      status: 'ambiguous',
      relevantFiles: [],
      relevantSymbols: [],
      relevantDecisions: [],
      openQuestions: [],
      architectureSummary: { stack: [], coreHubs: [], relevantDependencies: [] },
      unresolvedQuestions: ['Task description is empty or missing. Please specify a concrete task or objective.'],
      warnings: ['Empty task provided.'],
      budgetStatus: { bytes: 0, truncated: false },
    };
    const jsonStr = JSON.stringify(emptyPkg, null, 2);
    const budgeted = enforceBudget(jsonStr, undefined, maxBytes);
    emptyPkg.budgetStatus = {
      bytes: Buffer.byteLength(budgeted.text, 'utf8'),
      truncated: budgeted.truncated,
    };
    return emptyPkg;
  }

  const keywords = extractTaskKeywords(trimmedTask);
  const filesIndex = store.getAll();
  const filePaths = Object.keys(filesIndex);

  const metadata = store.getMetadata();
  const fileHashes = Object.fromEntries(Object.entries(filesIndex).map(([p, e]) => [p, e.hash]));
  const repoVersionHashes = store.getRepoVersionHashes(fileHashes, metadata.parserVersion);
  const sortedManifestPaths = Object.keys(repoVersionHashes).sort();
  const manifestDigest = createHash('sha256')
    .update(sortedManifestPaths.map(p => `${p}:${repoVersionHashes[p]}`).join('|'))
    .digest('hex');

  const contextFingerprint = createHash('sha256')
    .update(JSON.stringify({
      rootPath,
      projectRootHash: metadata.projectRootHash,
      formatVersion: metadata.formatVersion,
      parserVersion: metadata.parserVersion,
      task: trimmedTask.toLowerCase(),
      maxBytes: maxBytes ?? null,
      options: normalizedOptions,
      manifestDigest,
    }))
    .digest('hex')
    .slice(0, 16);

  const cacheKey = getTaskContextCacheKey(rootPath, contextFingerprint, trimmedTask, maxBytes, normalizedOptions);
  const cached = getTaskContextCache(cacheKey);
  if (cached) return cached;

  if (filePaths.length === 0) {
    warnings.push('Index store is empty. Proceeding with fallback memory and search.');
  }

  // 1. Identify relevant symbols & files
  const scoredFiles = new Map<string, { entry: FileIndexEntry; score: number; matchedSymbols: string[] }>();

  // Check for symbol mentions in task
  const allSymbolsFound: Array<SymbolDef & { path: string }> = [];
  for (const kw of keywords) {
    try {
      const syms = findSymbol(rootPath, store, { name: kw });
      for (const s of syms) {
        allSymbolsFound.push(s);
        const current = scoredFiles.get(s.path) || { entry: filesIndex[s.path]!, score: 0, matchedSymbols: [] };
        current.score += 10;
        if (!current.matchedSymbols.includes(s.name)) {
          current.matchedSymbols.push(s.name);
        }
        if (filesIndex[s.path]) {
          scoredFiles.set(s.path, current);
        }
      }
    } catch {}
  }

  // Keyword scoring over file paths, symbols, and contents
  for (const [relPath, entry] of Object.entries(filesIndex)) {
    if (!entry) continue;
    let fileScore = 0;
    const lowerPath = relPath.toLowerCase();
    const matchedSyms: string[] = [];

    for (const kw of keywords) {
      if (lowerPath.includes(kw)) {
        fileScore += 5;
      }
      for (const sym of entry.symbols) {
        if (sym.name.toLowerCase().includes(kw)) {
          fileScore += 4;
          if (!matchedSyms.includes(sym.name)) matchedSyms.push(sym.name);
        }
      }
      for (const imp of entry.imports) {
        if (imp.toLowerCase().includes(kw)) {
          fileScore += 2;
        }
      }
    }

    if (fileScore > 0) {
      const existing = scoredFiles.get(relPath);
      const totalScore = (existing?.score || 0) + fileScore;
      const combinedSyms = Array.from(new Set([...(existing?.matchedSymbols || []), ...matchedSyms]));
      scoredFiles.set(relPath, { entry, score: totalScore, matchedSymbols: combinedSyms });
    }
  }

  // Sort and select the configured number of relevant files.
  const sortedFiles = Array.from(scoredFiles.entries())
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, normalizedOptions.maxRelevantFiles);

  const relevantFiles = sortedFiles.map(([relPath, data]) => {
    let snippet: string | undefined;
    try {
      const readRes = readProjectFile(rootPath, relPath);
      if (normalizedOptions.includeSnippets && readRes.content) {
        snippet = readRes.content.split(/\r?\n/).slice(0, normalizedOptions.snippetLines).join('\n');
      }
    } catch {}

    return {
      path: relPath,
      lang: data.entry.lang,
      lines: data.entry.lines,
      matchingSymbols: data.matchedSymbols,
      relevanceScore: data.score,
      ...(snippet !== undefined ? { snippet } : {}),
    };
  });

  // Unique relevant symbols from selected files or symbol searches
  const relevantSymbolsMap = new Map<string, SymbolDef & { path: string }>();
  for (const sf of sortedFiles) {
    for (const sym of sf[1].entry.symbols) {
      if (sf[1].matchedSymbols.includes(sym.name) || keywords.some(kw => sym.name.toLowerCase().includes(kw))) {
        relevantSymbolsMap.set(`${sf[0]}:${sym.name}`, { ...sym, path: sf[0] });
      }
    }
  }
  for (const s of allSymbolsFound) {
    relevantSymbolsMap.set(`${s.path}:${s.name}`, s);
  }

  const relevantSymbols = Array.from(relevantSymbolsMap.values()).slice(0, normalizedOptions.maxRelevantSymbols).map(s => ({
    name: s.name,
    kind: s.kind,
    path: s.path,
    line: s.line,
    signature: s.signature,
  }));

  // 2. Memory & Prior Decisions Retrieval
  let memoryNotes: MemoryNote[] = [];
  try {
    memoryNotes = loadMemoryNotes(rootPath);
  } catch (err: any) {
    warnings.push(`Failed to load memory notes: ${err.message}`);
  }

  // Search memory notes using meaningful task keywords (not the full task sentence),
  // deduplicate results by id, and preserve decision/question filtering.
  const seenIds = new Set<string>();
  const searchedMemory: MemoryNote[] = [];
  for (const kw of keywords) {
    let matches: MemoryNote[] = [];
    try {
      matches = searchMemoryNotes(memoryNotes, kw);
    } catch {}
    for (const m of matches) {
      if (!seenIds.has(m.id)) {
        seenIds.add(m.id);
        searchedMemory.push(m);
      }
    }
  }
  const relevantDecisions = searchedMemory.filter(n => n.kind === 'decision');
  const openQuestions = searchedMemory.filter(n => n.kind === 'question');

  if (openQuestions.length > 0) {
    for (const q of openQuestions) {
      unresolvedQuestions.push(q.note || q.topic);
    }
  }

  // 3. Architecture & Dependency Summary
  let stack: string[] = [];
  let coreHubs: string[] = [];
  let relevantDependencies: string[] = [];

  try {
    const depGraph = buildDependencyGraph(rootPath, store);
    coreHubs = depGraph.hubs.slice(0, 5).map(h => `${h.path} (${h.dependentCount} dependents)`);

    const depSet = new Set<string>();
    for (const [relPath] of sortedFiles) {
      const node = depGraph.nodes[relPath];
      if (node && node.resolvedImports) {
        node.resolvedImports.forEach(imp => depSet.add(imp));
      }
    }
    relevantDependencies = Array.from(depSet).slice(0, 20);
  } catch (err: any) {
    warnings.push(`Dependency graph analysis skipped: ${err.message}`);
  }

  try {
    const repoMapText = buildRepoMap(rootPath, store, { depth: normalizedOptions.repoMapDepth });
    const firstLine = repoMapText.split('\n').find(l => l.includes('Stack:'));
    if (firstLine) {
      stack = firstLine.replace(/.*Stack:\s*/, '').split(',').map(s => s.trim());
    }
  } catch {}

  const status = relevantFiles.length === 0 && keywords.length > 0 ? 'degraded' : 'success';
  if (relevantFiles.length === 0) {
    warnings.push('No direct file matches found for task keywords. Context package contains architectural overview and memory notes.');
    unresolvedQuestions.push('Which specific files or modules are impacted by this task?');
  }

  const pkg: TaskContextPackage = {
    task: trimmedTask,
    contextFingerprint,
    options: normalizedOptions,
    status,
    relevantFiles,
    relevantSymbols,
    relevantDecisions,
    openQuestions,
    architectureSummary: {
      stack,
      coreHubs,
      relevantDependencies,
    },
    unresolvedQuestions,
    warnings,
    budgetStatus: {
      bytes: 0,
      truncated: false,
    },
  };

  const jsonStr = JSON.stringify(pkg, null, 2);
  const budgeted = enforceBudget(jsonStr, undefined, maxBytes);
  pkg.budgetStatus = {
    bytes: Buffer.byteLength(budgeted.text, 'utf8'),
    truncated: budgeted.truncated,
  };

  setTaskContextCache(cacheKey, pkg);
  return pkg;
}
