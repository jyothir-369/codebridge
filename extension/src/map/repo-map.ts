import * as fs from 'node:fs';
import * as path from 'node:path';
import { IndexStore } from '../index/store.js';
import { buildDependencyGraph } from '../index/dependency-graph.js';

export interface RepoMapOptions {
  depth?: number | undefined;
  path?: string | undefined;
}

export function buildRepoMap(projectRoot: string, store: IndexStore, options: RepoMapOptions = {}): string {
  const depth = options.depth ?? 2;
  const targetSubpath = options.path ? options.path.replace(/\\/g, '/') : '';

  const filesIndex = store.getAll();

  // 1. Detect Stack
  const stack: string[] = [];
  try {
    if (fs.existsSync(path.join(projectRoot, 'package.json'))) {
      const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      stack.push('Node.js / TypeScript');
      if (deps['react']) stack.push('React');
      if (deps['next']) stack.push('Next.js');
      if (deps['express']) stack.push('Express');
    }
    if (fs.existsSync(path.join(projectRoot, 'requirements.txt')) || fs.existsSync(path.join(projectRoot, 'pyproject.toml'))) {
      stack.push('Python');
    }
    if (fs.existsSync(path.join(projectRoot, 'go.mod'))) {
      stack.push('Go');
    }
    if (fs.existsSync(path.join(projectRoot, 'Cargo.toml'))) {
      stack.push('Rust');
    }
  } catch {}

  if (stack.length === 0) stack.push('General');

  // 2. Entry points & Test files & TODO counts & Dependency Graph
  const entryPoints: string[] = [];
  let testFileCount = 0;
  let totalTodos = 0;
  const moduleExports: Record<string, string[]> = {};

  const depGraph = buildDependencyGraph(projectRoot, store);

  try {
    const pkgPath = path.join(projectRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      if (pkg.main) entryPoints.push(pkg.main);
      if (pkg.bin) {
        if (typeof pkg.bin === 'string') entryPoints.push(pkg.bin);
        else if (typeof pkg.bin === 'object') {
          Object.values(pkg.bin).forEach(b => { if (typeof b === 'string') entryPoints.push(b); });
        }
      }
    }
  } catch {}

  // Tree structure up to depth
  const tree: Record<string, { files: number; lines: number; subdirs: any }> = {};
  let totalFiles = 0;
  let totalLines = 0;

  for (const [relPath, entry] of Object.entries(filesIndex)) {
    if (targetSubpath && !relPath.startsWith(targetSubpath)) {
      continue;
    }

    totalFiles++;
    totalLines += entry.lines;

    if (relPath.includes('test') || relPath.includes('spec') || relPath.includes('__tests__')) {
      testFileCount++;
    }

    if (entry.todos && entry.todos.length > 0) {
      totalTodos += entry.todos.length;
    }

    // Check entry points by name
    const baseName = path.basename(relPath).toLowerCase();
    if (/^(server|main|index|app)\.(ts|js|py|go)$/.test(baseName)) {
      if (!entryPoints.includes(relPath)) {
        entryPoints.push(relPath);
      }
    }

    // Exports
    const exports = entry.symbols
      .filter(s => s.signature.startsWith('export ') || s.kind === 'class' || s.kind === 'function')
      .map(s => s.name);
    if (exports.length > 0) {
      moduleExports[relPath] = exports.slice(0, 10);
    }

    // Build directory tree up to depth
    const parts = relPath.split('/');
    if (parts.length <= depth + 1) {
      let curr = tree;
      for (let i = 0; i < Math.min(parts.length - 1, depth); i++) {
        const part = parts[i]!;
        if (!curr[part]) {
          curr[part] = { files: 0, lines: 0, subdirs: {} };
        }
        curr[part].files++;
        curr[part].lines += entry.lines;
        curr = curr[part].subdirs;
      }
    }
  }

  // Format as structured markdown / text within 8 KB
  const lines: string[] = [];
  lines.push(`# Repo Map: ${path.basename(projectRoot)}`);
  lines.push(`- **Stack**: ${stack.join(', ')}`);
  lines.push(`- **Files**: ${totalFiles} | **Lines**: ${totalLines} | **Tests**: ${testFileCount} | **TODOs**: ${totalTodos}`);
  lines.push(`- **Dependency Intelligence**: ${Object.keys(depGraph.nodes).length} modules analyzed | ${depGraph.cycles.length} circular cycles | ${depGraph.isolated.length} isolated files`);

  if (entryPoints.length > 0) {
    lines.push(`- **Entry Points**: ${entryPoints.join(', ')}`);
  }

  lines.push(`\n## Directory Tree (depth ${depth})`);
  const renderTree = (node: any, indent = 0) => {
    for (const [name, data] of Object.entries(node)) {
      const prefix = '  '.repeat(indent);
      const d: any = data;
      lines.push(`${prefix}- ${name}/ (${d.files} files, ${d.lines} lines)`);
      if (indent + 1 < depth && d.subdirs) {
        renderTree(d.subdirs, indent + 1);
      }
    }
  };
  renderTree(tree);

  lines.push(`\n## Key Modules & Exports`);
  const modEntries = Object.entries(moduleExports).slice(0, 20);
  for (const [mod, exp] of modEntries) {
    lines.push(`- \`${mod}\`: ${exp.join(', ')}`);
  }

  if (depGraph.hubs.length > 0) {
    lines.push(`\n## Core Hubs (Most Dependents)`);
    for (const hub of depGraph.hubs.slice(0, 5)) {
      if (hub.dependentCount > 0) {
        lines.push(`- \`${hub.path}\`: imported by ${hub.dependentCount} files`);
      }
    }
  }

  const result = lines.join('\n');
  if (result.length > 8192) {
    return result.slice(0, 8192) + '\n[Repo map truncated to fit 8KB limit]';
  }
  return result;
}
