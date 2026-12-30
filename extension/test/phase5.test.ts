import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { parseTS } from '../src/index/parsers/ts.js';
import { parsePython } from '../src/index/parsers/python.js';
import { Indexer } from '../src/index/indexer.js';
import { buildRepoMap } from '../src/map/repo-map.js';
import { findSymbol } from '../src/index/symbol-finder.js';

const sampleProjectRoot = path.resolve('fixtures/sample-project');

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

test('Tokenizer ignores declarations in strings and comments', () => {
  const code = `
    // function fakeComment() {}
    const str = "function fakeString() {}";
    function realFunction() {}
  `;
  const result = parseTS(code);
  // Should find: str (the actual const), realFunction - but NOT fakeComment (in comment) or fakeString (in string literal)
  assert.strictEqual(result.symbols.length, 2);
  const names = result.symbols.map(s => s.name);
  assert.ok(names.includes('str'));
  assert.ok(names.includes('realFunction'));
  assert.ok(!names.includes('fakeComment'));
  assert.ok(!names.includes('fakeString'));
});

test('TS Parser extracts imports, symbols and TODOs correctly', () => {
  const filePath = path.join(sampleProjectRoot, 'src/index.ts');
  const content = fs.readFileSync(filePath, 'utf-8');
  const parsed = parseTS(content);

  assert.strictEqual(parsed.imports.includes('./auth.js'), true);
  assert.strictEqual(parsed.imports.includes('./users.js'), true);
  assert.strictEqual(parsed.todos.length > 0, true);
  assert.strictEqual(parsed.todos[0]?.text.includes('TODO'), true);
});

test('Python Parser extracts imports and functions correctly', () => {
  const filePath = path.join(sampleProjectRoot, 'python/main.py');
  const content = fs.readFileSync(filePath, 'utf-8');
  const parsed = parsePython(content);

  assert.strictEqual(parsed.imports.includes('sys'), true);
  assert.strictEqual(parsed.imports.includes('utils'), true);
  assert.strictEqual(parsed.symbols.some(s => s.name === 'main'), true);
  assert.strictEqual(parsed.todos.length > 0, true);
});

test('IndexStore and Indexer build and cache index', async () => {
  const { projectRoot, cleanup } = createIsolatedSampleProject();
  try {
    const indexer = new Indexer(projectRoot);
    await indexer.buildFullIndex();

    const store = indexer.getStore();
    const entry = store.get('src/index.ts');
    assert.strictEqual(entry !== undefined, true);
    assert.strictEqual(entry?.lang, 'ts');

    const authEntry = store.get('src/auth.ts');
    assert.strictEqual(authEntry !== undefined, true);
  } finally {
    cleanup();
  }
});

test('Repo map builds correctly within size target', async () => {
  const { projectRoot, cleanup } = createIsolatedSampleProject();
  try {
    const indexer = new Indexer(projectRoot);
    await indexer.buildFullIndex();

    const map = buildRepoMap(projectRoot, indexer.getStore(), { depth: 2 });
    assert.strictEqual(typeof map, 'string');
    assert.strictEqual(map.length <= 8192, true);
  } finally {
    cleanup();
  }
});

test('findSymbol locates symbols and references', async () => {
  const { projectRoot, cleanup } = createIsolatedSampleProject();
  try {
    const indexer = new Indexer(projectRoot);
    await indexer.buildFullIndex();

    const symbols = findSymbol(projectRoot, indexer.getStore(), { name: 'main', references: true });
    assert.strictEqual(symbols.length > 0, true);
    assert.strictEqual(symbols[0]?.name, 'main');
  } finally {
    cleanup();
  }
});
