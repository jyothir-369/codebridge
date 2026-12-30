import * as fs from 'node:fs';
import * as path from 'node:path';
import { IndexStore } from './store.js';
import { TOOL_RESPONSE_MAX } from '@codebridge/shared';

export interface DependencyNode {
  path: string;
  imports: string[];
  importsOffset?: number;
  totalImports?: number;
  resolvedImports: string[];
  resolvedImportsOffset?: number;
  totalResolvedImports?: number;
  dependents: string[];
  dependentsOffset?: number;
  totalDependents?: number;
}

export interface DependencyGraphOptions {
  limit?: number | undefined;
  offset?: number | undefined;
  importsOffset?: number | undefined;
  resolvedImportsOffset?: number | undefined;
  dependentsOffset?: number | undefined;
}

export interface DependencyGraphResult {
  error?: string;
  message?: string;
  nodes: Record<string, DependencyNode>;
  totalNodes: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  cycles: string[][];
  totalCycles: number;
  cyclesCapped: boolean;
  cyclesTruncated: boolean;
  hubs: Array<{ path: string; dependentCount: number }>;
  totalHubs: number;
  hubsTruncated: boolean;
  isolated: string[];
  totalIsolated: number;
  isolatedTruncated: boolean;
}

const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;
const MAX_METADATA_ITEMS = 50;
const MAX_NODE_ADJACENCY = 100;
const TARGET_BYTE_LIMIT = 70_000; // Strictly below TOOL_RESPONSE_MAX (100,000 bytes)

export function buildDependencyGraph(projectRoot: string, store: IndexStore, options: DependencyGraphOptions = {}): DependencyGraphResult {
  const files = store.getAll();
  const nodes: Record<string, DependencyNode> = {};

  // Load tsconfig.json baseUrl and paths aliases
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

  // Initialize nodes
  for (const relPath of Object.keys(files)) {
    nodes[relPath] = {
      path: relPath,
      imports: files[relPath]!.imports || [],
      resolvedImports: [],
      dependents: [],
    };
  }

  // Resolve imports robustly
  for (const [relPath, node] of Object.entries(nodes)) {
    const fileDir = path.dirname(relPath);
    const resolvedSet = new Set<string>();

    for (const imp of node.imports) {
      // 1. TypeScript Path Aliases & baseUrl
      let resolvedAlias = false;
      for (const { prefix, targets } of pathAliases) {
        if (imp.startsWith(prefix)) {
          const suffix = imp.slice(prefix.length);
          for (const target of targets) {
            const candidateBase = path.join(baseUrl, target, suffix).replace(/\\/g, '/');
            const possibleExtensions = ['', '.ts', '.tsx', '.js', '.jsx', '.py', '/index.ts', '/index.js'];
            for (const ext of possibleExtensions) {
              const candidate = candidateBase + ext;
              if (files[candidate]) {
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

      // 2. Relative imports (TS/Python: . / ..)
      if (imp.startsWith('.')) {
        let dotCount = 0;
        while (dotCount < imp.length && imp[dotCount] === '.') {
          dotCount++;
        }
        // `from . import helper` is stored as `.` plus `.helper`.
        if (dotCount === imp.length) {
          // Handle case where only '.' remains (importing the module itself)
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
            if (files[candidate]) {
              resolvedSet.add(candidate);
              matched = true;
              break;
            }
          }

          if (!matched && files[candidateBase]) {
            resolvedSet.add(candidateBase);
          }
        }
      } else {
        // 3. Absolute or package imports
        if (files[imp]) {
          resolvedSet.add(imp);
        } else {
          const matchingFile = Object.keys(files).find(f =>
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

    node.resolvedImports = Array.from(resolvedSet);
    for (const dep of node.resolvedImports) {
      if (nodes[dep]) {
        if (!nodes[dep]!.dependents.includes(relPath)) {
          nodes[dep]!.dependents.push(relPath);
        }
      }
    }
  }

  // Detect circular dependencies (DFS cycle detection)
  const cycles: string[][] = [];
  const seenCycleKeys = new Set<string>();
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const pathStack: string[] = [];
  const MAX_CYCLES = 200;
  let totalCyclesCount = 0;
  let cyclesCapped = false;

  function dfs(curr: string) {
    visiting.add(curr);
    pathStack.push(curr);

    const node = nodes[curr];
    if (node) {
      for (const next of node.resolvedImports) {
        if (visiting.has(next)) {
          const cycleStartIndex = pathStack.indexOf(next);
          if (cycleStartIndex !== -1) {
            const cycle = pathStack.slice(cycleStartIndex);
            // Canonicalize by rotation and direction so the same loop is one cycle.
            const doubled = cycle.concat(cycle);
            let canonical = cycle.join('->');
            let reverseCanonical = [...cycle].reverse().join('->');
            for (let r = 0; r < cycle.length; r++) {
              const rotated = doubled.slice(r, r + cycle.length).join('->');
              if (rotated < canonical) canonical = rotated;
              const rev = doubled.slice(r, r + cycle.length).reverse().join('->');
              if (rev < reverseCanonical) reverseCanonical = rev;
            }
            const cycleKey = canonical < reverseCanonical ? canonical : reverseCanonical;
            if (!seenCycleKeys.has(cycleKey)) {
              seenCycleKeys.add(cycleKey);
              totalCyclesCount++;
              if (cycles.length < MAX_CYCLES) {
                cycles.push(cycle);
              } else {
                cyclesCapped = true;
              }
            }
          }
        } else if (!visited.has(next)) {
          dfs(next);
        }
      }
    }

    pathStack.pop();
    visiting.delete(curr);
    visited.add(curr);
  }

  for (const relPath of Object.keys(nodes)) {
    if (!visited.has(relPath)) {
      dfs(relPath);
    }
  }

  const allHubs = Object.values(nodes)
    .map(n => ({ path: n.path, dependentCount: n.dependents.length }))
    .sort((a, b) => b.dependentCount - a.dependentCount);

  const allIsolated = Object.values(nodes)
    .filter(n => n.resolvedImports.length === 0 && n.dependents.length === 0)
    .map(n => n.path);

  // Validate integer offset and limit
  const allPaths = Object.keys(nodes).sort();
  const totalNodes = allPaths.length;

  const rawOffset = options.offset !== undefined && !isNaN(Number(options.offset)) ? Math.floor(Number(options.offset)) : 0;
  const offset = Math.max(0, Math.min(rawOffset, totalNodes));

  const rawLimit = options.limit !== undefined && !isNaN(Number(options.limit)) ? Math.floor(Number(options.limit)) : DEFAULT_PAGE_SIZE;
  const limit = Math.max(1, Math.min(rawLimit, MAX_PAGE_SIZE));

  const impOffset = Math.max(0, options.importsOffset ?? 0);
  const resImpOffset = Math.max(0, options.resolvedImportsOffset ?? 0);
  const depOffset = Math.max(0, options.dependentsOffset ?? 0);

  // Byte-aware pagination with adjacency list continuation support
  const paginatedNodes: Record<string, DependencyNode> = {};
  let currentOffset = offset;
  let bytesCount = 0;

  for (let i = offset; i < allPaths.length; i++) {
    const p = allPaths[i]!;
    const rawNode = nodes[p]!;

    const totalImports = rawNode.imports.length;
    const boundedImports = rawNode.imports.slice(impOffset, impOffset + MAX_NODE_ADJACENCY);

    const totalResolved = rawNode.resolvedImports.length;
    const boundedResolved = rawNode.resolvedImports.slice(resImpOffset, resImpOffset + MAX_NODE_ADJACENCY);

    const totalDeps = rawNode.dependents.length;
    const boundedDeps = rawNode.dependents.slice(depOffset, depOffset + MAX_NODE_ADJACENCY);

    const processedNode: DependencyNode = {
      path: rawNode.path,
      imports: boundedImports,
      importsOffset: impOffset,
      totalImports,
      resolvedImports: boundedResolved,
      resolvedImportsOffset: resImpOffset,
      totalResolvedImports: totalResolved,
      dependents: boundedDeps,
      dependentsOffset: depOffset,
      totalDependents: totalDeps,
    };

    const nodeJson = JSON.stringify({ [p]: processedNode });
    const nodeBytes = Buffer.byteLength(nodeJson, 'utf8');

    // If single node exceeds TOOL_RESPONSE_MAX by itself, return explicit error instead of overflow or truncation
    if (nodeBytes > TOOL_RESPONSE_MAX) {
      return {
        error: 'node_too_large',
        message: `Dependency node "${p}" exceeds TOOL_RESPONSE_MAX (${TOOL_RESPONSE_MAX} bytes). Adjacency list too large.`,
        nodes: {},
        totalNodes,
        offset,
        limit,
        nextOffset: null,
        cycles: [],
        totalCycles: totalCyclesCount,
        cyclesCapped,
        cyclesTruncated: false,
        hubs: [],
        totalHubs: 0,
        hubsTruncated: false,
        isolated: [],
        totalIsolated: 0,
        isolatedTruncated: false,
      };
    }

    if (Object.keys(paginatedNodes).length >= limit || (bytesCount + nodeBytes > TARGET_BYTE_LIMIT && Object.keys(paginatedNodes).length > 0)) {
      break;
    }

    paginatedNodes[p] = processedNode;
    bytesCount += nodeBytes;
    currentOffset = i + 1;
  }

  let nextOffset = currentOffset < totalNodes ? currentOffset : null;

  const pagePaths = Object.keys(paginatedNodes);
  const buildResult = (page: Record<string, DependencyNode>, pageNext: number | null): DependencyGraphResult => ({
    nodes: page,
    totalNodes,
    offset,
    limit,
    nextOffset: pageNext,
    cycles: cycles.slice(0, MAX_METADATA_ITEMS),
    totalCycles: totalCyclesCount,
    cyclesCapped,
    cyclesTruncated: cycles.length > MAX_METADATA_ITEMS || cyclesCapped,
    hubs: allHubs.slice(0, MAX_METADATA_ITEMS),
    totalHubs: allHubs.length,
    hubsTruncated: allHubs.length > MAX_METADATA_ITEMS,
    isolated: allIsolated.slice(0, MAX_METADATA_ITEMS),
    totalIsolated: allIsolated.length,
    isolatedTruncated: allIsolated.length > MAX_METADATA_ITEMS,
  });

  // Pretty-printed tool output includes metadata, so drop trailing nodes until the
  // serialized page itself fits. A single node that cannot fit was already rejected.
  while (pagePaths.length > 1 && Buffer.byteLength(JSON.stringify(buildResult(paginatedNodes, nextOffset), null, 2), 'utf8') > TARGET_BYTE_LIMIT) {
    const dropped = pagePaths.pop()!;
    delete paginatedNodes[dropped];
    const droppedIndex = allPaths.indexOf(dropped);
    nextOffset = droppedIndex >= 0 ? droppedIndex : nextOffset;
  }

  return buildResult(paginatedNodes, nextOffset);
}
