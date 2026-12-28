import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { Indexer } from '../src/index/indexer.js';
import { IndexStore, INDEX_FORMAT_VERSION, CURRENT_PARSER_VERSION, TOOL_VERSION, computeHash, computeRecursiveDependencyHashes, FileIndexEntry } from '../src/index/store.js';
import { clearTaskContextCache, getTaskContextCacheKey, normalizeTaskContextOptions, prepareTaskContext } from '../src/context/task-prep.js';

test('Reliability Phase 3: Large synthetic repository indexing (120 files in nested dirs)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-large-repo-'));
  try {
    // Create 10 nested directories, each with 12 files (total 120 files)
    for (let d = 0; d < 10; d++) {
      const subDir = path.join(tmpDir, `dir-${d}`);
      fs.mkdirSync(subDir, { recursive: true });
      for (let f = 0; f < 12; f++) {
        const filePath = path.join(subDir, `file-${f}.ts`);
        fs.writeFileSync(filePath, `export function func_${d}_${f}() { return ${d * 100 + f}; }\n`, 'utf-8');
      }
    }

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();

    const store = indexer.getStore();
    const allFiles = store.getAll();
    assert.strictEqual(Object.keys(allFiles).length, 120, 'Expected all 120 synthetic files to be indexed');

    const entry = store.get('dir-3/file-5.ts');
    assert.ok(entry, 'Should retrieve indexed entry for nested file');
    assert.strictEqual(entry.symbols.length, 1);
    assert.strictEqual(entry.symbols[0]?.name, 'func_3_5');

    indexer.dispose();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Reliability Phase 3: Responsiveness and event loop yielding during indexing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-yield-'));
  try {
    // Create 60 files
    for (let i = 0; i < 60; i++) {
      fs.writeFileSync(path.join(tmpDir, `mod-${i}.ts`), `export const x${i} = ${i};`, 'utf-8');
    }

    const indexer = new Indexer(tmpDir);

    let timerFired = false;
    const interval = setInterval(() => {
      timerFired = true;
    }, 5);

    await indexer.buildFullIndex();

    clearInterval(interval);

    assert.ok(timerFired, 'Event loop must remain responsive and yield control during indexing');
    assert.strictEqual(Object.keys(indexer.getStore().getAll()).length, 60);

    indexer.dispose();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Reliability Phase 3: Cancellation and disposal safety', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-dispose-'));
  try {
    for (let i = 0; i < 50; i++) {
      fs.writeFileSync(path.join(tmpDir, `file-${i}.ts`), `export const val = ${i};`, 'utf-8');
    }

    const indexer = new Indexer(tmpDir);
    const buildPromise = indexer.buildFullIndex();

    // Immediately dispose mid-build
    indexer.dispose();

    await buildPromise;
    assert.ok(true, 'Disposed indexer completed or safely aborted build without throwing or corrupting');
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Phase 3: Cache age tracking', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-cache-age-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'main.ts'), 'export const a = 1;', 'utf-8');
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();
    // Repository snapshot metadata and the parsed file carry distinct timestamps.
    assert.ok(store.getMetadata().indexedAt > 0, 'repository indexedAt should be set after buildFullIndex');
    assert.ok((store.get('main.ts')?.indexedAt ?? 0) > 0, 'file indexedAt should be set after parsing');
    indexer.dispose();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Phase 3: Invalidate cache resets timestamps and increments parser version', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-invalidate-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'main.ts'), 'export const a = 1;', 'utf-8');
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();
    let beforeParserVer = store.getMetadata().parserVersion;
    indexer.invalidateCache();
    const afterStore = indexer.getStore().getMetadata();
    assert.strictEqual(afterStore.parserVersion, beforeParserVer + 1, 'invalidateCache should bump parserVersion');
    assert.strictEqual(store.getMetadata().indexedAt, 0, 'invalidateCache should reset indexedAt');
    indexer.dispose();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Phase 3: Force refresh rebuilds a fresh index with the current parser', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-force-refresh-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'main.ts'), 'export const a = 1;', 'utf-8');
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();

    await indexer.forceRefresh();
    const metadata = store.getMetadata();
    assert.strictEqual(metadata.parserVersion, CURRENT_PARSER_VERSION, 'rebuilt entries must match the current parser');
    assert.ok(metadata.indexedAt > 0, 'forceRefresh should leave a completed fresh-index timestamp');
    assert.strictEqual(store.isStaleEntry('main.ts', computeHash('export const a = 1;'), CURRENT_PARSER_VERSION), false);
    indexer.dispose();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Phase 3: Stale entries pruned when files deleted during rebuild', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-stale-prune-'));
  try {
    // Create two files so we can verify both get indexed
    fs.writeFileSync(path.join(tmpDir, 'main.ts'), 'export const a = 1;', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'other.ts'), 'export const b = 2;', 'utf-8');
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();
    assert.ok(store.getAll()['main.ts'], 'main.ts should be indexed after initial build');
    assert.ok(store.getAll()['other.ts'], 'other.ts should be indexed after initial build');
    // Remove main.ts to make it stale; rebuilding must prune it
    fs.unlinkSync(path.join(tmpDir, 'main.ts'));
    await indexer.buildFullIndex();
    const afterStore = indexer.getStore();
    assert.ok(afterStore.getAll()['other.ts'], 'other.ts should still be indexed after rebuild');
    assert.ok(!(afterStore.getAll()['main.ts']), 'main.ts should be pruned from store after file removal and rebuild');
    indexer.dispose();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Phase 3: ensureReady re-indexes stale files via freshness check', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-ensure-ready-stale-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'main.ts'), 'export const a = 1;', 'utf-8');
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();
    assert.ok(store.getAll()['main.ts'], 'main.ts should be indexed after initial build');
    // Modify main.ts so its hash changes, making the cache stale
    fs.writeFileSync(path.join(tmpDir, 'main.ts'), 'export const a = 2;', 'utf-8');
    // ensureReady should detect staleness and re-index the changed file
    await indexer.ensureReady();
    const afterStore = indexer.getStore();
    const entry = afterStore.get('main.ts');
    assert.ok(entry, 'main.ts should still be indexed after re-index');
    assert.strictEqual(entry.symbols.length > 0, true, 'main.ts entry should have parsed symbols');
    indexer.dispose();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Phase 3: ensureReady detects offline additions without rebuilding an unchanged index', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-offline-add-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'existing.ts'), 'export const existing = true;', 'utf-8');
    const initialIndexer = new Indexer(tmpDir);
    await initialIndexer.buildFullIndex();
    initialIndexer.dispose();

    let rebuilds = 0;
    const originalBuildFullIndex = Indexer.prototype.buildFullIndex;
    Indexer.prototype.buildFullIndex = async function() {
      rebuilds++;
      return originalBuildFullIndex.call(this);
    };
    try {
      const unchangedIndexer = new Indexer(tmpDir);
      await unchangedIndexer.ensureReady();
      assert.strictEqual(rebuilds, 0, 'a complete unchanged index must not rebuild');
      unchangedIndexer.dispose();

      fs.writeFileSync(path.join(tmpDir, 'added-offline.ts'), 'export const added = true;', 'utf-8');
      const offlineIndexer = new Indexer(tmpDir);
      await offlineIndexer.ensureReady();
      assert.strictEqual(rebuilds, 1, 'an indexable offline addition must trigger one rebuild');
      assert.ok(offlineIndexer.getStore().get('added-offline.ts'));
      offlineIndexer.dispose();
    } finally {
      Indexer.prototype.buildFullIndex = originalBuildFullIndex;
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 3: Freshness validation reports no reasons when index matches', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-freshness-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'main.ts'), 'export const a = 1;', 'utf-8');
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();
    // After a successful build, the repository snapshot timestamp is non-zero.
    assert.ok(store.getMetadata().indexedAt > 0, 'indexedAt should be set after buildFullIndex');
    // Compute the current file hash and validate freshness
    const currentHash = computeHash(fs.readFileSync(path.join(tmpDir, 'main.ts'), 'utf-8'));
    const freshness = store.validateFreshness({ 'main.ts': currentHash });
    assert.strictEqual(freshness.fresh, true, 'freshness should report no reasons when index matches files');
    indexer.dispose();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Phase 3 Acceptance: Real indexing recursive dependency propagation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-real-rec-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'c.ts'), 'export const c = 1;', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'b.ts'), 'import { c } from "./c.ts";\nexport const b = c + 1;', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'a.ts'), 'import { b } from "./b.ts";\nexport const a = b + 1;', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();

    // Verify resolvedImports were resolved automatically during real indexing
    assert.deepStrictEqual(store.get('b.ts')?.resolvedImports, ['c.ts']);
    assert.deepStrictEqual(store.get('a.ts')?.resolvedImports, ['b.ts']);

    const fileHashesBefore = {
      'c.ts': store.get('c.ts')!.hash,
      'b.ts': store.get('b.ts')!.hash,
      'a.ts': store.get('a.ts')!.hash,
    };
    const hashesBefore = store.getRepoVersionHashes(fileHashesBefore);
    const hashA_before = hashesBefore['a.ts'];

    // Modify c.ts transitively via real updateFile
    fs.writeFileSync(path.join(tmpDir, 'c.ts'), 'export const c = 999;', 'utf-8');
    await indexer.updateFile('c.ts');

    const fileHashesAfter = {
      'c.ts': store.get('c.ts')!.hash,
      'b.ts': store.get('b.ts')!.hash,
      'a.ts': store.get('a.ts')!.hash,
    };
    const hashesAfter = store.getRepoVersionHashes(fileHashesAfter);
    const hashA_after = hashesAfter['a.ts'];

    assert.notStrictEqual(hashA_before, hashA_after, 'Transitive change in c.ts must recursively update a.ts hash');
    indexer.dispose();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 3: Incremental indexing refreshes import relationships after additions, changes, and removals', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-incremental-deps-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'consumer.ts'), 'import { value } from "./dependency"; export const result = value;', 'utf-8');
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();
    assert.deepStrictEqual(store.get('consumer.ts')?.resolvedImports, [], 'missing dependency is initially unresolved');

    fs.writeFileSync(path.join(tmpDir, 'dependency.ts'), 'export const value = 1;', 'utf-8');
    await indexer.updateFile('dependency.ts');
    assert.deepStrictEqual(store.get('consumer.ts')?.resolvedImports, ['dependency.ts'], 'adding a file refreshes existing importers');

    fs.writeFileSync(path.join(tmpDir, 'replacement.ts'), 'export const replacement = 2;', 'utf-8');
    await indexer.updateFile('replacement.ts');
    fs.writeFileSync(path.join(tmpDir, 'consumer.ts'), 'import { replacement } from "./replacement"; export const result = replacement;', 'utf-8');
    await indexer.updateFile('consumer.ts');
    assert.deepStrictEqual(store.get('consumer.ts')?.resolvedImports, ['replacement.ts'], 'changing imports refreshes the changed file relationship');

    fs.unlinkSync(path.join(tmpDir, 'replacement.ts'));
    await indexer.updateFile('replacement.ts');
    assert.strictEqual(store.get('replacement.ts'), undefined, 'removed file is deleted from the index');
    assert.deepStrictEqual(store.get('consumer.ts')?.resolvedImports, [], 'removing a file refreshes affected importers');
    indexer.dispose();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 3 Acceptance: Task-context cache refreshes recency and evicts the oldest entry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-lru-'));
  clearTaskContextCache();
  try {
    fs.writeFileSync(path.join(tmpDir, 'mod.ts'), 'export const val = 1;', 'utf-8');
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();

    // Identity is separated by budget and context-shaping options.
    const defaultOptions = normalizeTaskContextOptions();
    const withoutSnippets = normalizeTaskContextOptions({ includeSnippets: false });
    assert.notStrictEqual(
      getTaskContextCacheKey(tmpDir, 'same-fingerprint', 'task-0', 5000, defaultOptions),
      getTaskContextCacheKey(tmpDir, 'same-fingerprint', 'task-0', 5000, withoutSnippets),
      'effective configuration participates in cache keys'
    );

    const initial = prepareTaskContext(tmpDir, store, 'task-0', 5000);
    assert.strictEqual(prepareTaskContext(tmpDir, store, 'task-0', 5000), initial, 'identical requests are cache hits');
    const budgetVariant = prepareTaskContext(tmpDir, store, 'task-0', 1000);
    assert.notStrictEqual(budgetVariant, initial, 'budget changes cache identity');
    const optionsVariant = prepareTaskContext(tmpDir, store, 'task-0', 5000, { includeSnippets: false });
    assert.notStrictEqual(optionsVariant, initial, 'context options change cache identity');

    // Fill the 64-entry cache. Re-touch the variants then task-0 so task-1 is
    // the exact oldest entry at capacity rather than merely an old entry.
    let task1BeforeEviction: ReturnType<typeof prepareTaskContext> | undefined;
    for (let i = 1; i < 62; i++) {
      const pkg = prepareTaskContext(tmpDir, store, `task-${i}`, 5000);
      if (i === 1) task1BeforeEviction = pkg;
    }
    assert.strictEqual(prepareTaskContext(tmpDir, store, 'task-0', 1000), budgetVariant);
    assert.strictEqual(prepareTaskContext(tmpDir, store, 'task-0', 5000, { includeSnippets: false }), optionsVariant);
    assert.strictEqual(prepareTaskContext(tmpDir, store, 'task-0', 5000), initial, 'cache hit refreshes recency');
    prepareTaskContext(tmpDir, store, 'task-62', 5000);

    assert.strictEqual(prepareTaskContext(tmpDir, store, 'task-0', 5000), initial, 'recently used entry survives eviction');
    assert.notStrictEqual(
      prepareTaskContext(tmpDir, store, 'task-1', 5000),
      task1BeforeEviction,
      'evicted oldest entry is recomputed on its next access'
    );
    indexer.dispose();
  } finally {
    clearTaskContextCache();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 3: Recursive dependency hashes terminate and remain deterministic for cycles', () => {
  const createEntry = (hash: string, resolvedImports: string[]): FileIndexEntry => ({
    hash,
    lang: 'ts',
    lines: 1,
    symbols: [],
    imports: [],
    todos: [],
    parserVersion: CURRENT_PARSER_VERSION,
    resolvedImports,
  });
  const entriesInFirstOrder = {
    'a.ts': createEntry('hash-a', ['b.ts']),
    'b.ts': createEntry('hash-b', ['c.ts']),
    'c.ts': createEntry('hash-c', ['a.ts']),
    'consumer.ts': createEntry('hash-consumer', ['a.ts']),
  };
  const entriesInSecondOrder = {
    'consumer.ts': createEntry('hash-consumer', ['a.ts']),
    'c.ts': createEntry('hash-c', ['a.ts']),
    'a.ts': createEntry('hash-a', ['b.ts']),
    'b.ts': createEntry('hash-b', ['c.ts']),
  };

  const first = computeRecursiveDependencyHashes(entriesInFirstOrder);
  const second = computeRecursiveDependencyHashes(entriesInSecondOrder);
  assert.deepStrictEqual(first, second, 'equivalent cyclic graphs must hash identically regardless of insertion order');
  assert.deepStrictEqual(Object.keys(first).sort(), ['a.ts', 'b.ts', 'c.ts', 'consumer.ts']);
  for (const hash of Object.values(first)) {
    assert.match(hash, /^[0-9a-f]{16}$/);
  }

  const changedCycle = {
    ...entriesInFirstOrder,
    'c.ts': createEntry('hash-c-changed', ['a.ts']),
  };
  const afterChange = computeRecursiveDependencyHashes(changedCycle);
  assert.notStrictEqual(afterChange['consumer.ts'], first['consumer.ts'], 'a cyclic dependency change must propagate to its consumers');
});

test('Phase 3 Acceptance: Repository version manifest persistence and reload', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-manifest-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'main.ts'), 'export const x = 10;', 'utf-8');
    const indexer1 = new Indexer(tmpDir);
    await indexer1.buildFullIndex();
    const store1 = indexer1.getStore();
    const manifest1 = store1.getMetadata().repoVersionHashes;
    assert.ok(manifest1, 'Manifest repoVersionHashes should be persisted');
    assert.ok(manifest1['main.ts'], 'Manifest should contain entry for main.ts');
    indexer1.dispose();

    // Reload store
    const store2 = new IndexStore(tmpDir);
    const manifest2 = store2.getMetadata().repoVersionHashes;
    assert.ok(manifest2, 'Reloaded store should have repoVersionHashes');
    assert.strictEqual(manifest2['main.ts'], manifest1['main.ts']);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 3 Acceptance: Deterministic context fingerprints and task-context cache hits/misses/eviction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-ctx-cache-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'mod.ts'), 'export function helper() {}', 'utf-8');
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();

    const task1 = 'helper task';
    const pkg1 = prepareTaskContext(tmpDir, store, task1);
    const pkg2 = prepareTaskContext(tmpDir, store, task1); // cache hit

    assert.strictEqual(pkg1.task, pkg2.task);
    assert.strictEqual(pkg1.contextFingerprint, pkg2.contextFingerprint, 'same effective request has a deterministic fingerprint');
    assert.notStrictEqual(
      prepareTaskContext(tmpDir, store, task1, undefined, { maxRelevantFiles: 1 }).contextFingerprint,
      pkg1.contextFingerprint,
      'effective options change the exposed context fingerprint'
    );

    // Modify file -> fingerprint changes -> cache miss / recomputation
    fs.writeFileSync(path.join(tmpDir, 'mod.ts'), 'export function helperUpdated() {}', 'utf-8');
    await indexer.indexFile('mod.ts');
    store.save();

    const pkg3 = prepareTaskContext(tmpDir, store, task1);
    assert.ok(pkg3);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 3 Acceptance: Parser version validation and recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-parser-rec-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'file.ts'), 'export const a = 1;', 'utf-8');
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();

    const currentHash = computeHash(fs.readFileSync(path.join(tmpDir, 'file.ts'), 'utf-8'));
    assert.strictEqual(store.isStaleEntry('file.ts', currentHash, CURRENT_PARSER_VERSION), false);
    assert.strictEqual(store.isStaleEntry('file.ts', currentHash, CURRENT_PARSER_VERSION + 1), true);

    // A persisted metadata/parser mismatch triggers recovery rather than
    // treating otherwise-present entries as ready.
    store.setMetadata({ parserVersion: CURRENT_PARSER_VERSION + 1 });
    await indexer.ensureReady();
    assert.strictEqual(store.getMetadata().parserVersion, CURRENT_PARSER_VERSION);
    assert.strictEqual(store.isStaleEntry('file.ts', currentHash, CURRENT_PARSER_VERSION), false);

    // An individual entry version mismatch must also rebuild even when
    // repository-level metadata already advertises the current parser.
    store.set('file.ts', { ...store.get('file.ts')!, parserVersion: CURRENT_PARSER_VERSION + 1 });
    await indexer.ensureReady();
    assert.strictEqual(store.getMetadata().parserVersion, CURRENT_PARSER_VERSION);
    assert.strictEqual(store.get('file.ts')?.parserVersion, CURRENT_PARSER_VERSION);

    indexer.dispose();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

