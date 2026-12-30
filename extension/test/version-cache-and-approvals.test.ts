import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { IndexStore, computeHash } from '../src/index/store.js';
import { Indexer } from '../src/index/indexer.js';
import { requiresApproval, isDeniedByDefault, createApprovalRequest, logAuditEntry, getAuditLogs, redactedInText } from '../src/tools/approval.js';
import { validateToolResult } from '../src/tools/quality.js';

test('IndexStore: version-aware cache metadata tracking', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-version-'));
  try {
    const store = new IndexStore(tmpDir);

    const hash1 = computeHash('content v1');
    const hash2 = computeHash('content v2');

    // Set metadata with version info
    store.setMetadata({
      formatVersion: 2,
      parserVersion: 1,
      projectRootHash: 'abc123',
      indexedAt: Date.now(),
      toolVersion: 'codebridge@1.0.0',
      fileCount: 1,
    });

    store.set('file1.ts', {
      hash: hash1,
      lang: 'ts',
      lines: 1,
      symbols: [],
      imports: [],
      todos: [],
      parserVersion: 1,
      indexedAt: Date.now(),
    });

    const metadata = store.getMetadata();
    assert.strictEqual(metadata.formatVersion, 2);
    assert.strictEqual(metadata.parserVersion, 1);
    assert.strictEqual(metadata.toolVersion, 'codebridge@1.0.0');

    // Cache should validate: same hash + same parser version
    const entry = store.get('file1.ts');
    assert.ok(entry);
    assert.strictEqual(entry.hash, hash1);
    assert.strictEqual(entry.parserVersion, 1);

    assert.strictEqual(store.isStaleEntry('file1.ts', hash1, 1), false);
    assert.strictEqual(store.isStaleEntry('file1.ts', hash2, 1), true); // hash changed
    assert.strictEqual(store.isStaleEntry('file1.ts', hash1, 2), true); // parser version changed
    assert.strictEqual(store.isStaleEntry('nonexistent.ts', hash1, 1), true); // missing file
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('IndexStore: invalidateCache increments parser version', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-invalidate-'));
  try {
    const store = new IndexStore(tmpDir);

    const before = store.getMetadata().parserVersion;
    store.invalidateCache();
    const after = store.getMetadata().parserVersion;

    assert.strictEqual(after, before + 1);
    assert.strictEqual(store.getMetadata().indexedAt, 0);
    assert.strictEqual(store.getMetadata().fileCount, 0);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Approval: createApprovalRequest returns unique ID', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-approval-'));
  try {
    const req1 = createApprovalRequest(tmpDir, 'read_files', { path: 'a.ts' }, 'claude');
    const req2 = createApprovalRequest(tmpDir, 'read_files', { path: 'b.ts' }, 'claude');
    const id1 = req1.id;
    const id2 = req2.id;
    assert.strictEqual(typeof id1, 'string', `id1 should be a string, got ${typeof id1}`);
    assert.strictEqual(typeof id2, 'string', `id2 should be a string, got ${typeof id2}`);
    assert.ok(id1.startsWith('appr-'));
    assert.ok(id2.startsWith('appr-'));
    assert.notStrictEqual(id1, id2);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Approval: logAuditEntry and getAuditLogs', () => {
  logAuditEntry({
    id: 'audit-test-1',
    timestamp: new Date().toISOString(),
    tool: 'read_files',
    argsSummary: '{}',
    client: 'claude',
    status: 'success',
    durationMs: 50,
    bytesReturned: 1000,
    redactedCount: 0,
  });

  const logs = getAuditLogs();
  assert.ok(logs.length > 0);
  const found = logs.find(l => l.id === 'audit-test-1');
  assert.ok(found);
  assert.strictEqual(found.tool, 'read_files');
  assert.strictEqual(found.status, 'success');
});

test('Approval: redactedInText counts secrets', () => {
  const text = 'API_KEY = "sk-1234567890abcdef" and TOKEN = "tok_abcdef"';
  const count = redactedInText(text);
  assert.strictEqual(count, 2);
});

test('Quality gate: validateToolResult accepts valid MCP-style results', () => {
  const tool = {
    name: 'echo',
    title: 'Echo',
    description: 'Echo tool',
    inputSchema: { type: 'object', properties: {}, required: [] },
    annotations: { readOnlyHint: true },
    handler: async () => 'test',
  } as any;

  const result = { content: [{ type: 'text', text: 'hello world' }] };
  const gate = validateToolResult(tool, result);
  assert.strictEqual(gate.valid, true);
  assert.strictEqual(gate.errors.length, 0);
});

test('Quality gate: validateToolResult rejects null', () => {
  const tool = {
    name: 'echo',
    title: 'Echo',
    description: 'Echo tool',
    inputSchema: { type: 'object', properties: {}, required: [] },
    annotations: { readOnlyHint: true },
    handler: async () => 'test',
  } as any;

  const gate = validateToolResult(tool, null);
  assert.strictEqual(gate.valid, false);
  assert.ok(gate.errors.length > 0);
});

test('Quality gate: validateToolResult rejects text item missing text', () => {
  const tool = {
    name: 'echo',
    title: 'Echo',
    description: 'Echo tool',
    inputSchema: { type: 'object', properties: {}, required: [] },
    annotations: { readOnlyHint: true },
    handler: async () => 'test',
  } as any;

  // Text type item without text property is invalid
  const gate = validateToolResult(tool, { content: [{ type: 'text' }] });
  assert.strictEqual(gate.valid, false);
  assert.ok(gate.errors.some(e => e.includes('text')));
});

test('Indexer: store.setMetadata persists format version', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-indexer-version-'));
  try {
    const indexer = new IndexStore(tmpDir);
    const hash = computeHash('content');
    indexer.set('test.ts', {
      hash,
      lang: 'ts',
      lines: 1,
      symbols: [],
      imports: [],
      todos: [],
      parserVersion: 1,
      indexedAt: Date.now(),
    });

    indexer.setMetadata({ formatVersion: 2, parserVersion: 1 });
    indexer.save();

    const reloaded = new IndexStore(tmpDir);
    const meta = reloaded.getMetadata();
    assert.strictEqual(meta.formatVersion, 2);
    assert.strictEqual(meta.parserVersion, 1);

    assert.strictEqual(reloaded.isStaleEntry('test.ts', hash, 1), false);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
