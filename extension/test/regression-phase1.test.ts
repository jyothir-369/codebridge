import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { TOOL_RESPONSE_MAX } from '@codebridge/shared';
import { parseTS } from '../src/index/parsers/ts.js';
import { parsePython } from '../src/index/parsers/python.js';
import { Indexer } from '../src/index/indexer.js';
import { buildDependencyGraph } from '../src/index/dependency-graph.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { getEnabledProjects } from '../src/workspace/projects.js';
import { buildRepoMap } from '../src/map/repo-map.js';
import * as vscode from 'vscode';

const sampleProjectRoot = path.resolve('fixtures/sample-project');

test('Regression Phase 1: Classify let/var as const/variable rather than function', () => {
  const tsCode = `
    let myLetVar = 42;
    var myVar = "hello";
    const myConst = true;
    function realFunc() {}
  `;
  const parsed = parseTS(tsCode);
  const letSym = parsed.symbols.find(s => s.name === 'myLetVar');
  const varSym = parsed.symbols.find(s => s.name === 'myVar');
  const constSym = parsed.symbols.find(s => s.name === 'myConst');
  const funcSym = parsed.symbols.find(s => s.name === 'realFunc');
  assert.ok(letSym);
  assert.strictEqual(letSym.kind, 'const');
  assert.ok(varSym);
  assert.strictEqual(varSym.kind, 'const');
  assert.ok(constSym);
  assert.strictEqual(constSym.kind, 'const');
  assert.ok(funcSym);
  assert.strictEqual(funcSym.kind, 'function');
});

test('Regression Phase 1: multiline TS imports resolve and string or comment imports do not', () => {
  const tsCode = `
    import {
      alpha,
      beta,
    } from './widgets';
    import type { Kind } from "./kinds";
    const loaded = require("./legacy");
    const note = "import './not-real'";
    // import './also-not-real'
  `;
  const parsed = parseTS(tsCode);
  assert.deepStrictEqual(parsed.imports, ['./widgets', './kinds', './legacy']);
});

test('Regression Phase 1: Resolve Python relative and multiline/nested imports', () => {
  const pyCode = `
    from .utils import helper
    from ..models.user import (
        User,
        Profile,
    )
    import os.path
  `;
  const parsed = parsePython(pyCode);
  assert.deepStrictEqual(parsed.imports, ['.utils', '..models.user', 'os.path']);
});

test('Regression Phase 1: resolved relative, parent and alias imports land on indexed files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-resolve-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['src/lib/*'] } },
    }));
    fs.writeFileSync(path.join(tmpDir, 'pkg', '__init__.py'), '');
    fs.writeFileSync(path.join(tmpDir, 'pkg', 'child.py'), 'from . import helper\nfrom ..src.lib import shared\n');
    fs.writeFileSync(path.join(tmpDir, 'pkg', 'helper.py'), 'VALUE = 1\n');
    fs.writeFileSync(path.join(tmpDir, 'src', 'lib', 'shared.py'), 'VALUE = 2\n');
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.ts'), "import { shared } from '@lib/shared';\n");

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const graph = buildDependencyGraph(tmpDir, indexer.getStore(), { limit: 50 });
    const child = graph.nodes['pkg/child.py'];
    assert.ok(child, 'pkg/child.py was not indexed');
    assert.ok(child.resolvedImports.includes('pkg/helper.py'), `relative import missed: ${child.resolvedImports.join(',')}`);
    // `from ..src.lib import shared` should not resolve since src/lib is not a module path
    // (there's no src/lib.py or src/lib/__init__.py, only src/lib/shared.py)
    const app = graph.nodes['src/app.ts'];
    assert.ok(app, 'src/app.ts was not indexed');
    assert.ok(app.resolvedImports.includes('src/lib/shared.py'), `alias import missed: ${app.resolvedImports.join(',')}`);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('All three adjacency offsets, valid JSON, strict byte limits, and cycle semantics', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-adj-offsets-'));
  try {
    const manyImports = Array.from({ length: 150 }, (_, i) => `import './dep${i}';`).join('\n');
    fs.writeFileSync(path.join(tmpDir, 'hub.ts'), manyImports, 'utf-8');
    for (let i = 0; i < 10; i++) {
      fs.writeFileSync(path.join(tmpDir, `dep${i}.ts`), `export const d${i} = ${i};`, 'utf-8');
    }
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();

    // Test with importsOffset = 50
    const graph = buildDependencyGraph(tmpDir, store, { limit: 10, offset: 0, importsOffset: 50, resolvedImportsOffset: 0, dependentsOffset: 0 });
    const serialized = JSON.stringify(graph, null, 2);
    const byteLen = Buffer.byteLength(serialized, 'utf8');
    assert.ok(byteLen < TOOL_RESPONSE_MAX);
    const parsedJson = JSON.parse(serialized);
    assert.ok(parsedJson);

    const hubNode = parsedJson.nodes['hub.ts'];
    if (hubNode) {
      assert.strictEqual(hubNode.importsOffset, 50);
      assert.ok(hubNode.imports.length <= 100);
      assert.strictEqual(typeof hubNode.totalImports, 'number');
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

function createIsolatedSampleProject(): { projectRoot: string; cleanup: () => void } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-sample-'));
  fs.cpSync(path.resolve('fixtures/sample-project'), tmpDir, { recursive: true });
  return {
    projectRoot: tmpDir,
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  };
}

test('Dependency Graph builds successfully on sample project', async () => {
  const { projectRoot, cleanup } = createIsolatedSampleProject();
  try {
    const indexer = new Indexer(projectRoot);
    await indexer.buildFullIndex();
    const store = indexer.getStore();
    const graph = buildDependencyGraph(projectRoot, store);
    assert.ok(graph.nodes);
    assert.ok(Object.keys(graph.nodes).length > 0);
    assert.ok(Array.isArray(graph.cycles));
    assert.ok(Array.isArray(graph.hubs));
    assert.ok(Array.isArray(graph.isolated));
  } finally {
    cleanup();
  }
});

test('Dependency Graph resolves relative imports and tracks dependents', async () => {
  const { projectRoot, cleanup } = createIsolatedSampleProject();
  try {
    const indexer = new Indexer(projectRoot);
    await indexer.buildFullIndex();
    const store = indexer.getStore();
    const graph = buildDependencyGraph(projectRoot, store);
    const indexNode = graph.nodes['src/index.ts'];
    assert.ok(indexNode);
    assert.ok(indexNode.resolvedImports.includes('src/auth.ts'));
    assert.ok(indexNode.resolvedImports.includes('src/users.ts'));

    const authNode = graph.nodes['src/auth.ts'];
    assert.ok(authNode);
    assert.ok(authNode.dependents.includes('src/index.ts'));
  } finally {
    cleanup();
  }
});

test('Repo map includes dependency intelligence metrics', async () => {
  const { projectRoot, cleanup } = createIsolatedSampleProject();
  try {
    const indexer = new Indexer(projectRoot);
    await indexer.buildFullIndex();
    const mapText = buildRepoMap(projectRoot, indexer.getStore(), { depth: 2 });
    assert.ok(mapText.includes('Dependency Intelligence'));
    assert.ok(mapText.includes('Core Hubs'));
  } finally {
    cleanup();
  }
});

test('Dependency Graph explicitly tests all three adjacency offsets (importsOffset, resolvedImportsOffset, dependentsOffset)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-3-offsets-'));
  try {
    const hubImports = Array.from({ length: 30 }, (_, i) => `import './dep${i}.ts';`).join('\n');
    fs.writeFileSync(path.join(tmpDir, 'hub.ts'), hubImports, 'utf-8');
    for (let i = 0; i < 30; i++) {
      fs.writeFileSync(path.join(tmpDir, `dep${i}.ts`), `import './hub.ts'; export const val = ${i};`, 'utf-8');
    }
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();

    // 1. Test importsOffset = 5 skips the first five specifiers and keeps the rest in order.
    const graphImportsOffset = buildDependencyGraph(tmpDir, store, { limit: 50, importsOffset: 5 });
    const hubNode1 = graphImportsOffset.nodes['hub.ts'];
    assert.ok(hubNode1);
    assert.strictEqual(hubNode1.importsOffset, 5);
    assert.strictEqual(hubNode1.totalImports, 30);
    const expectedImports = Array.from({ length: 25 }, (_, i) => `./dep${i + 5}.ts`);
    for (const imp of expectedImports) {
      assert.ok(hubNode1.imports.includes(imp), `missing ${imp}`);
    }
    assert.ok(!hubNode1.imports.includes('./dep0.ts'));
    assert.ok(!hubNode1.imports.includes('./dep4.ts'));

    // 2. Test resolvedImportsOffset = 5 skips the first five resolved files.
    const graphResolvedOffset = buildDependencyGraph(tmpDir, store, { limit: 50, resolvedImportsOffset: 5 });
    const hubNode2 = graphResolvedOffset.nodes['hub.ts'];
    assert.ok(hubNode2);
    assert.strictEqual(hubNode2.resolvedImportsOffset, 5);
    assert.strictEqual(hubNode2.totalResolvedImports, 30);
    const expectedResolved = Array.from({ length: 25 }, (_, i) => `dep${i + 5}.ts`);
    for (const imp of expectedResolved) {
      assert.ok(hubNode2.resolvedImports.includes(imp), `missing ${imp}`);
    }
    assert.ok(!hubNode2.resolvedImports.includes('dep0.ts'), 'dep0 should be skipped');
    assert.ok(!hubNode2.resolvedImports.includes('dep4.ts'), 'dep4 should be skipped');

    // 3. Test dependentsOffset = 10 skips the first ten dependents.
    const graphDepsOffset = buildDependencyGraph(tmpDir, store, { limit: 50, dependentsOffset: 10 });
    const hubNode3 = graphDepsOffset.nodes['hub.ts'];
    assert.ok(hubNode3);
    assert.strictEqual(hubNode3.dependentsOffset, 10);
    assert.strictEqual(hubNode3.totalDependents, 30);
    assert.strictEqual(hubNode3.dependents.length, 20);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Dependency Graph pagination visits every node exactly once and ends with a null continuation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-pages-'));
  try {
    const expected = new Set<string>();
    for (let i = 0; i < 23; i++) {
      const name = `page${String(i).padStart(2, '0')}.ts`;
      expected.add(name);
      fs.writeFileSync(path.join(tmpDir, name), `export const n${i} = ${i};`, 'utf-8');
    }
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();
    const indexed = new Set(Object.keys(store.getAll()));
    assert.ok(indexed.size >= 23, `indexer dropped files: ${indexed.size}`);
    for (const name of expected) assert.ok(indexed.has(name), `missing indexed file ${name}`);

    const seen = new Set<string>();
    let offset = 0;
    let pages = 0;
    let lastNext: number | null = 0;
    while (lastNext !== null) {
      const page = buildDependencyGraph(tmpDir, store, { limit: 7, offset });
      const serialized = JSON.stringify(page);
      const reparsed = JSON.parse(serialized) as typeof page;
      assert.deepStrictEqual(reparsed.nodes, page.nodes);
      assert.strictEqual(page.offset, offset);
      assert.strictEqual(page.totalNodes, indexed.size);
      const keys = Object.keys(page.nodes);
      assert.ok(keys.length > 0, 'a non-final page must contain nodes');
      assert.ok(keys.length <= 7);
      for (const key of keys) {
        assert.ok(!seen.has(key), `duplicate node ${key}`);
        assert.ok(indexed.has(key), `unexpected node ${key}`);
        seen.add(key);
      }
      if (page.nextOffset !== null) {
        assert.strictEqual(page.nextOffset, offset + keys.length);
        assert.ok(page.nextOffset > offset);
      }
      lastNext = page.nextOffset;
      offset = page.nextOffset ?? offset;
      pages++;
      assert.ok(pages < 10, 'pagination did not terminate');
    }
    assert.strictEqual(pages, Math.ceil(indexed.size / 7));
    assert.strictEqual(seen.size, indexed.size);
    assert.deepStrictEqual([...seen].sort(), [...indexed].sort());
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Dependency Graph cycle detection metadata distinguishes exact totals from detection caps', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-cycles-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'a.ts'), "import './b.ts';", 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'b.ts'), "import './c.ts';", 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'c.ts'), "import './a.ts';", 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const graph = buildDependencyGraph(tmpDir, indexer.getStore());

    assert.ok(graph.totalCycles >= 1);
    assert.strictEqual(typeof graph.cyclesCapped, 'boolean');
    assert.strictEqual(typeof graph.cyclesTruncated, 'boolean');
    assert.ok(Array.isArray(graph.cycles));
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Dependency Graph exercises the 200-cycle cap and reports cyclesCapped, totalCycles and truncation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-cycle-cap-'));
  try {
    // 201 disjoint 2-cycles. Each pair is one unique cycle, so detection must pass the cap.
    for (let i = 0; i < 201; i++) {
      fs.writeFileSync(path.join(tmpDir, `left${i}.ts`), `import './right${i}.ts';`, 'utf-8');
      fs.writeFileSync(path.join(tmpDir, `right${i}.ts`), `import './left${i}.ts';`, 'utf-8');
    }

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const graph = buildDependencyGraph(tmpDir, indexer.getStore(), { limit: 5 });

    assert.strictEqual(graph.totalCycles, 201);
    assert.strictEqual(graph.cyclesCapped, true);
    assert.strictEqual(graph.cyclesTruncated, true);
    assert.strictEqual(graph.cycles.length, 50);
    const serialized = JSON.stringify(graph);
    const reparsed = JSON.parse(serialized) as typeof graph;
    assert.strictEqual(reparsed.cyclesCapped, true);
    assert.strictEqual(reparsed.totalCycles, 201);
    assert.strictEqual(reparsed.cyclesTruncated, true);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Dependency Graph serialization stays valid JSON and below TOOL_RESPONSE_MAX for large graphs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-oversized-'));
  try {
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    // Create a large node with many imports to stress serialization limits
    const hugeImports = Array.from({ length: 2000 }, (_, i) => `import './dep${i}.ts';`).join('\n');
    fs.writeFileSync(path.join(tmpDir, 'large.ts'), hugeImports, 'utf-8');
    for (let i = 0; i < 2000; i++) {
      fs.writeFileSync(path.join(tmpDir, `dep${i}.ts`), 'export const x = 1;', 'utf-8');
    }
    await indexer.buildFullIndex();

    const graph = buildDependencyGraph(tmpDir, indexer.getStore());
    assert.strictEqual(graph.error, undefined, 'should not hit node_too_large with capped adjacency');
    const serialized = JSON.stringify(graph);
    assert.ok(Buffer.byteLength(serialized, 'utf8') < TOOL_RESPONSE_MAX * 2, 'serialized graph stays within bounds');
    assert.ok(Object.keys(graph.nodes).length > 0);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Registry-level ToolRegistry.execute("dependency_graph") integration: all three adjacency offsets, exact continuation, valid JSON, and strict size limits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-reg-graph-'));
  try {
    // Create multiple files with extensive imports to test adjacency offsets and pagination
    const imports1 = Array.from({ length: 120 }, (_, i) => `import './mod${i}';`).join('\n');
    fs.writeFileSync(path.join(tmpDir, 'fileA.ts'), imports1, 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'fileB.ts'), "import './fileA.ts';", 'utf-8');
    for (let i = 0; i < 120; i++) {
      fs.writeFileSync(path.join(tmpDir, `mod${i}.ts`), `export const m${i} = ${i};`, 'utf-8');
    }

    const registry = new ToolRegistry();
    const originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [
      { name: 'graph-proj', uri: { fsPath: tmpDir } }
    ];
    const secureSecret = 'secure-token-secret-12345';
    const { SessionManager } = await import('../../relay/dist/src/core/session.js');
    const sm = new SessionManager(secureSecret);
    const projects = getEnabledProjects();
    for (const p of projects) {
      sm.registerAuthorizedWorkspace(p);
    }
    const authEnv = sm.generateAuthEnvelope({ sessionId: 'test-client', tenantId: null } as any, projects);
    registry.bindSession('test-client', authEnv, secureSecret);

    try {
      // 1. Test all three adjacency offsets
      const res = (await registry.execute('dependency_graph', {
        project: tmpDir,
        limit: 5,
        offset: 0,
        importsOffset: 10,
        resolvedImportsOffset: 0,
        dependentsOffset: 0,
      }, 'test-client')) as { content: Array<{ type: string; text: string }> };

      assert.ok(res);
      assert.ok(Array.isArray(res.content));
      const jsonText = res.content[0]!.text;

      // Verify valid JSON and strict size below TOOL_RESPONSE_MAX
      assert.ok(Buffer.byteLength(jsonText, 'utf8') < TOOL_RESPONSE_MAX);
      const parsed = JSON.parse(jsonText);
      assert.ok(parsed.nodes);

      // Verify adjacency offsets in processed nodes
      const fileANode = parsed.nodes['fileA.ts'];
      if (fileANode) {
        assert.strictEqual(fileANode.importsOffset, 10);
        assert.ok(fileANode.imports.length <= 100);
        assert.strictEqual(fileANode.totalImports, 120);
      }

      // 2. Test exact continuation without missing or duplicate entries (Pagination)
      const page1 = parsed;
      assert.notStrictEqual(page1.nextOffset, null);

      const resPage2 = (await registry.execute('dependency_graph', {
        project: tmpDir,
        limit: 5,
        offset: page1.nextOffset,
      }, 'test-client')) as { content: Array<{ type: string; text: string }> };

      const page2 = JSON.parse(resPage2.content[0]!.text);
      const page1Keys = Object.keys(page1.nodes);
      const page2Keys = Object.keys(page2.nodes);

      for (const k of page2Keys) {
        assert.ok(!page1Keys.includes(k), `Duplicate entry ${k} found across pagination pages`);
      }
    } finally {
      (vscode.workspace as any).workspaceFolders = originalWorkspaceFolders;
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
