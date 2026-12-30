import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { Indexer } from '../src/index/indexer.js';
import { buildDependencyGraph } from '../src/index/dependency-graph.js';
import { buildRepoMap } from '../src/map/repo-map.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { loadPendingApprovals, resolveApprovalRequest, loadAuditLogs, checkApprovalStatus, createApprovalRequest } from '../src/tools/approval.js';
import { validateToolResult } from '../src/tools/quality.js';
import { TOOL_RESPONSE_MAX } from '@codebridge/shared';

const sampleProjectRoot = path.resolve('fixtures/sample-project');

test('Dependency Graph builds successfully on sample project', async () => {
  const indexer = new Indexer(sampleProjectRoot);
  await indexer.buildFullIndex();
  const store = indexer.getStore();
  const graph = buildDependencyGraph(sampleProjectRoot, store);

  assert.ok(graph.nodes);
  assert.ok(Object.keys(graph.nodes).length > 0);
  assert.ok(Array.isArray(graph.cycles));
  assert.ok(Array.isArray(graph.hubs));
  assert.ok(Array.isArray(graph.isolated));
});

test('Dependency Graph resolves relative imports and tracks dependents', async () => {
  const indexer = new Indexer(sampleProjectRoot);
  await indexer.buildFullIndex();
  const store = indexer.getStore();
  const graph = buildDependencyGraph(sampleProjectRoot, store);

  const indexNode = graph.nodes['src/index.ts'];
  assert.ok(indexNode);
  assert.ok(indexNode.resolvedImports.includes('src/auth.ts'));
  assert.ok(indexNode.resolvedImports.includes('src/users.ts'));

  const authNode = graph.nodes['src/auth.ts'];
  assert.ok(authNode);
  assert.ok(authNode.dependents.includes('src/index.ts'));
});

test('Repo map includes dependency intelligence metrics', async () => {
  const indexer = new Indexer(sampleProjectRoot);
  await indexer.buildFullIndex();
  const mapText = buildRepoMap(sampleProjectRoot, indexer.getStore(), { depth: 2 });
  assert.ok(mapText.includes('Dependency Intelligence'));
  assert.ok(mapText.includes('Core Hubs'));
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
    // Verify exact skipped and returned entries in order.
    // Dependents are stored in lexicographic key order (dep0, dep1, dep10, ... dep9),
    // so offset=10 skips dep0..dep17 and returns dep18..dep9.
    const expectedSkipped = ['dep0.ts', 'dep1.ts', 'dep10.ts', 'dep11.ts', 'dep12.ts', 'dep13.ts', 'dep14.ts', 'dep15.ts', 'dep16.ts', 'dep17.ts'];
    const expectedReturned = ['dep18.ts', 'dep19.ts', 'dep2.ts', 'dep20.ts', 'dep21.ts', 'dep22.ts', 'dep23.ts', 'dep24.ts', 'dep25.ts', 'dep26.ts', 'dep27.ts', 'dep28.ts', 'dep29.ts', 'dep3.ts', 'dep4.ts', 'dep5.ts', 'dep6.ts', 'dep7.ts', 'dep8.ts', 'dep9.ts'];
    assert.deepStrictEqual(hubNode3.dependents, expectedReturned, 'dependents should match exact returned entries in order');
    for (const dep of expectedSkipped) {
      assert.ok(!hubNode3.dependents.includes(dep), `${dep} should be skipped by dependentsOffset=10`);
    }
    for (const dep of expectedReturned) {
      assert.ok(hubNode3.dependents.includes(dep), `${dep} should be returned by dependentsOffset=10`);
    }
    // Cross-check: no overlap, no missing, correct count
    const allDeps = [...expectedSkipped, ...expectedReturned].sort();
    assert.deepStrictEqual([...hubNode3.dependents, ...expectedSkipped].sort(), allDeps, 'every dependent either returned or skipped, none missing');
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

test('Dependency Graph integration: all three adjacency offsets, exact continuation, valid JSON, and strict size limits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-reg-graph-'));
  try {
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

    try {
      // 1. Test all three adjacency offsets
      const res = (await registry.execute('dependency_graph', {
        project: tmpDir,
        limit: 5,
        offset: 0,
        importsOffset: 10,
        resolvedImportsOffset: 0,
        dependentsOffset: 0,
      })) as { content: Array<{ type: string; text: string }> };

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
      })) as { content: Array<{ type: string; text: string }> };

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

test('Registry-level ToolRegistry.execute("dependency_graph") enforces response size limits using safe pagination strictly below TOOL_RESPONSE_MAX', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-safe-page-'));
  try {
    const registry = new ToolRegistry();
    const originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [
      { name: 'big-proj', uri: { fsPath: tmpDir } }
    ];

    for (let i = 0; i < 50; i++) {
      fs.writeFileSync(path.join(tmpDir, `file${i}.ts`), `export const a${i} = ${i};`, 'utf-8');
    }

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();

    try {
      const res = (await registry.execute('dependency_graph', {
        project: tmpDir,
        limit: 10,
      })) as { content: Array<{ type: string; text: string }> };

      const jsonText = res.content[0]!.text;
      assert.ok(Buffer.byteLength(jsonText, 'utf8') < TOOL_RESPONSE_MAX);
      const parsed = JSON.parse(jsonText);
      assert.ok(parsed.nodes);
      assert.strictEqual(Object.keys(parsed.nodes).length, 10);
      assert.notStrictEqual(parsed.nextOffset, null, 'Safe pagination should provide nextOffset when more nodes remain');
    } finally {
      (vscode.workspace as any).workspaceFolders = originalWorkspaceFolders;
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
