import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { Indexer } from '../src/index/indexer.js';
import { IndexStore } from '../src/index/store.js';
import { prepareTaskContext, extractTaskKeywords } from '../src/context/task-prep.js';
import { ToolRegistry } from '../src/tools/registry.js';

test('Product Phase 2: Filename tokenization and keyword extraction', () => {
  const task = 'Refactor indexer.ts and update websocket authentication in auth.ts';
  const keywords = extractTaskKeywords(task);

  assert.ok(keywords.includes('indexer'), 'Should tokenize indexer from indexer.ts');
  assert.ok(keywords.includes('ts'), 'Should tokenize ts from indexer.ts');
  assert.ok(keywords.includes('websocket'), 'Should preserve websocket technical term');
  assert.ok(keywords.includes('authentication'), 'Should preserve authentication technical term');
  assert.ok(keywords.includes('auth'), 'Should tokenize auth from auth.ts');
  assert.strictEqual(keywords.includes('and'), false, 'Should filter out stop words');
});

test('Product Phase 2: Symbol discovery and relevant-file ranking with real newlines', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-prod2-fixtures-'));
  try {
    const srcDir = path.join(tmpDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });

    // Ensure actual newlines in test source files
    const authContent = [
      'export function authenticateUser(token: string) {',
      '  return token === "secret";',
      '}',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(srcDir, 'auth.ts'), authContent, 'utf-8');

    const utilsContent = [
      'export function helperUtil() {',
      '  return 42;',
      '}',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(srcDir, 'utils.ts'), utilsContent, 'utf-8');

    // Create memory dir and notes with actual newlines and correct MemoryNote structure
    const codebridgeDir = path.join(tmpDir, '.codebridge');
    fs.mkdirSync(codebridgeDir, { recursive: true });

    const note1 = JSON.stringify({
      id: 'm1',
      kind: 'decision',
      topic: 'Authentication strategy',
      note: 'Use JWT for authentication tokens',
      by: 'test',
      at: new Date().toISOString()
    });
    const note2 = JSON.stringify({
      id: 'm2',
      kind: 'question',
      topic: 'Token refresh',
      note: 'Should we support OAuth refresh tokens?',
      by: 'test',
      at: new Date().toISOString()
    });

    fs.writeFileSync(path.join(codebridgeDir, 'memory.jsonl'), [note1, note2].join('\n') + '\n', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();

    // Verify indexer actually indexed the files
    const allFiles = store.getAll();
    assert.ok(allFiles['src/auth.ts'], 'auth.ts should be indexed');
    assert.ok(allFiles['src/utils.ts'], 'utils.ts should be indexed');

    const pkg = prepareTaskContext(tmpDir, store, 'Implement authenticateUser in auth.ts');

    assert.strictEqual(pkg.status, 'success');
    assert.ok(pkg.relevantFiles.length > 0, 'Should find relevant files');
    // auth.ts should rank higher than utils.ts due to symbol match
    assert.strictEqual(pkg.relevantFiles[0]?.path, 'src/auth.ts');
    assert.ok(pkg.relevantSymbols.some(s => s.name === 'authenticateUser'), 'authenticateUser symbol must be discoverable');
    assert.strictEqual(pkg.relevantDecisions.length, 1);
    assert.strictEqual(pkg.relevantDecisions[0]?.note, 'Use JWT for authentication tokens');

    indexer.dispose();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Product Phase 2: Handle empty or ambiguous tasks safely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-prod2-empty-'));
  try {
    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();
    const store = indexer.getStore();

    const pkg = prepareTaskContext(tmpDir, store, '   ');
    assert.strictEqual(pkg.status, 'ambiguous');
    assert.ok(pkg.unresolvedQuestions.length > 0);

    indexer.dispose();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Product Phase 2: Tool Registry integrates prepare_task_context tool successfully', async () => {
  const registry = new ToolRegistry();
  const tool = (registry as any).tools.get('prepare_task_context');
  assert.ok(tool, 'prepare_task_context tool should be registered in ToolRegistry');
  assert.strictEqual(tool.annotations?.readOnlyHint, true);
});
