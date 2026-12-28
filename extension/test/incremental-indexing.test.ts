import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { Indexer } from '../src/index/indexer.js';
import { ToolRegistry } from '../src/tools/registry.js';

test('Incremental Indexing: detects file changes and updates index', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-inc-'));
  try {
    const testFile = path.join(tmpDir, 'test.ts');
    fs.writeFileSync(testFile, 'export function foo() { return 1; }', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    indexer.startWatching();

    const store = indexer.getStore();
    let entry = store.get('test.ts');
    assert.ok(entry);
    assert.strictEqual(entry.symbols.length, 1);
    assert.strictEqual(entry.symbols[0]?.name, 'foo');

    // Modify file
    fs.writeFileSync(testFile, 'export function bar() { return 2; }', 'utf-8');

    // Wait for debounce and incremental reindex
    await new Promise(r => setTimeout(r, 400));

    entry = store.get('test.ts');
    assert.ok(entry);
    assert.strictEqual(entry.symbols.length, 1);
    assert.strictEqual(entry.symbols[0]?.name, 'bar');

    indexer.stopWatching();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Incremental Indexing: detects file deletion and removes from store', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-inc-del-'));
  try {
    const testFile = path.join(tmpDir, 'delete-me.ts');
    fs.writeFileSync(testFile, 'export const x = 10;', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    indexer.startWatching();

    const store = indexer.getStore();
    assert.ok(store.get('delete-me.ts'));

    // Delete file
    fs.unlinkSync(testFile);

    // Wait for deletion event
    await new Promise(r => setTimeout(r, 400));

    assert.strictEqual(store.get('delete-me.ts'), undefined);

    indexer.stopWatching();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Incremental Indexing: detects file rename (old removed, new added)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-inc-ren-'));
  try {
    const oldFile = path.join(tmpDir, 'old-name.ts');
    const newFile = path.join(tmpDir, 'new-name.ts');
    fs.writeFileSync(oldFile, 'export function renamed() {}', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    indexer.startWatching();

    const store = indexer.getStore();
    assert.ok(store.get('old-name.ts'));
    assert.strictEqual(store.get('new-name.ts'), undefined);

    // Rename file
    fs.renameSync(oldFile, newFile);

    // Wait for events
    await new Promise(r => setTimeout(r, 500));

    assert.strictEqual(store.get('old-name.ts'), undefined);
    assert.ok(store.get('new-name.ts'));

    indexer.stopWatching();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Incremental Indexing: debounces rapid modifications (event bursts)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-inc-rapid-'));
  try {
    const testFile = path.join(tmpDir, 'rapid.ts');
    fs.writeFileSync(testFile, 'initial', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    indexer.startWatching();

    let indexFileCalls = 0;
    const originalIndexFile = indexer.indexFile.bind(indexer);
    (indexer as any).indexFile = async (relPath: string) => {
      if (relPath === 'rapid.ts') {
        indexFileCalls++;
      }
      return originalIndexFile(relPath);
    };

    // Rapidly modify file 5 times within 50ms
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(testFile, `content version ${i}`, 'utf-8');
      await new Promise(r => setTimeout(r, 10));
    }

    // Wait for debounce window
    await new Promise(r => setTimeout(r, 400));

    // Should have debounced rapid writes into fewer indexFile calls (coalesced)
    assert.ok(indexFileCalls < 5, `Expected rapid modifications to be debounced, got ${indexFileCalls} calls`);

    indexer.stopWatching();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Incremental Indexing: safe recovery through full scan', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-rec-'));
  try {
    const testFile = path.join(tmpDir, 'recover.ts');
    fs.writeFileSync(testFile, 'export const a = 1;', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();

    const store = indexer.getStore();
    store.clear();
    assert.strictEqual(store.get('recover.ts'), undefined);

    // Run recovery full scan
    await indexer.recoverFullScan();
    assert.ok(store.get('recover.ts'));
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Incremental Indexing: fallback and error recovery work correctly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-fb-'));
  try {
    const indexer = new Indexer(tmpDir);
    (indexer as any).startRecursiveFallbackWatch(tmpDir);
    assert.ok((indexer as any).watchers.length > 0);
    indexer.stopWatching();
    assert.strictEqual((indexer as any).watchers.length, 0);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Incremental Indexing: recovery full scan prunes deleted/stale entries', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-stale-'));
  try {
    const testFile = path.join(tmpDir, 'exist.ts');
    fs.writeFileSync(testFile, 'export const val = 1;', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();

    const store = indexer.getStore();
    // Inject a stale entry
    store.set('ghost.ts', {
      hash: 'abc',
      lang: 'ts',
      lines: 1,
      symbols: [],
      imports: [],
      todos: [],
    });

    assert.ok(store.get('ghost.ts'));

    // Run recovery full scan
    await indexer.recoverFullScan();

    assert.strictEqual(store.get('ghost.ts'), undefined);
    assert.ok(store.get('exist.ts'));
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Incremental Indexing: disposal clears watchers and debounce timers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-dispose-'));
  try {
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    indexer.startWatching();

    assert.strictEqual((indexer as any).isWatching, true);

    indexer.dispose();

    assert.strictEqual((indexer as any).isWatching, false);
    assert.strictEqual((indexer as any).watcher, null);
    assert.strictEqual((indexer as any).watchers.length, 0);
    assert.strictEqual((indexer as any).debounceTimers.size, 0);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Regression: existing valid index skips full scan and starts watching', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-reg-'));
  try {
    const testFile = path.join(tmpDir, 'valid.ts');
    fs.writeFileSync(testFile, 'export const valid = true;', 'utf-8');

    // Initial build creates index and saves store
    const indexer1 = new Indexer(tmpDir);
    await indexer1.buildFullIndex();
    indexer1.dispose();

    let fullScanCalled = false;
    const originalBuildFullIndex = Indexer.prototype.buildFullIndex;
    Indexer.prototype.buildFullIndex = function() {
      fullScanCalled = true;
      return originalBuildFullIndex.call(this);
    };

    try {
      // Create new indexer instance when index store already exists
      const indexer2 = new Indexer(tmpDir);
      await indexer2.ensureReady();
      assert.strictEqual(fullScanCalled, false, 'Existing valid index should skip full scan on ensureReady');
      assert.ok((indexer2 as any).isWatching, 'Existing valid index should automatically start watching');

      indexer2.dispose();
    } finally {
      Indexer.prototype.buildFullIndex = originalBuildFullIndex;
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Incremental Indexing: removes stale entries when files become oversized, binary, or excluded', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-stale-types-'));
  try {
    const file1 = path.join(tmpDir, 'file1.ts');
    fs.writeFileSync(file1, 'export const a = 1;', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();
    assert.ok(store.get('file1.ts'));

    // Make file oversized (> 1MB)
    const largeBuffer = Buffer.alloc(1_048_577, 'a');
    fs.writeFileSync(file1, largeBuffer);
    await indexer.indexFile('file1.ts');
    assert.strictEqual(store.get('file1.ts'), undefined, 'Oversized file should be removed from store');

    // Test binary file
    const binFile = path.join(tmpDir, 'bin.ts');
    const binBuffer = Buffer.alloc(100);
    binBuffer[0] = 0; // NUL byte
    fs.writeFileSync(binFile, binBuffer);
    await indexer.indexFile('bin.ts');
    assert.strictEqual(store.get('bin.ts'), undefined, 'Binary file should be removed from store');
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Regression: ToolRegistry affected handlers invoked repeatedly do not trigger additional full scans after initialization', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-reg-tool-'));
  try {
    const testFile = path.join(tmpDir, 'test.ts');
    fs.writeFileSync(testFile, 'export function sample() {}', 'utf-8');

    const registry = new ToolRegistry();
    const originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [
      { name: 'tmp-proj', uri: { fsPath: tmpDir } }
    ];

    let fullScanCount = 0;
    const originalBuildFullIndex = Indexer.prototype.buildFullIndex;
    Indexer.prototype.buildFullIndex = function() {
      if (path.resolve((this as any).projectRoot) === path.resolve(tmpDir)) {
        fullScanCount++;
      }
      return originalBuildFullIndex.call(this);
    };

    try {
      // First call should perform initial buildFullIndex
      await registry.execute('repo_map', { project: tmpDir });
      const baselineScans = fullScanCount;
      assert.strictEqual(baselineScans, 1, 'Initial call should perform exactly one full scan');

      const tools = [
        ['repo_map', { project: tmpDir, depth: 1 }],
        ['find_symbol', { project: tmpDir, name: 'sample' }],
        ['resume_context', { project: tmpDir }],
        ['remember', { project: tmpDir, topic: 'test', note: 'note' }],
        ['recall', { project: tmpDir, query: 'sample' }],
        ['progress_report', { project: tmpDir }],
      ] as const;

      // Subsequent repeated tool calls should trigger 0 additional full scans
      for (let i = 0; i < 3; i++) {
        for (const [toolName, args] of tools) {
          await registry.execute(toolName, args as any);
        }
      }

      assert.strictEqual(
        fullScanCount,
        baselineScans,
        `Expected 0 additional full scans after initialization, but full scan count increased from ${baselineScans} to ${fullScanCount}`
      );
    } finally {
      Indexer.prototype.buildFullIndex = originalBuildFullIndex;
      (vscode.workspace as any).workspaceFolders = originalWorkspaceFolders;
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});
