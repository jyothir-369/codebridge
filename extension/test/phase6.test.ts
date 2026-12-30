import test from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { appendMemoryNote, loadMemoryNotes, searchMemoryNotes, getLatestBrief, compactMemory } from '../src/memory/memory.js';
import { saveSnapshot, changesSince } from '../src/memory/snapshot.js';
import { savePlan } from '../src/memory/planner.js';

test('Phase 6: Memory notes round-trip and validation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(process.cwd(), 'fixtures', 'test-mem-'));
  const codebridgeDir = path.join(tmpDir, '.codebridge');
  fs.mkdirSync(codebridgeDir, { recursive: true });

  const currentFiles = {
    'src/index.ts': { hash: 'abc123456789' },
  };

  // Test valid append
  const note1 = appendMemoryNote(
    tmpDir,
    {
      topic: 'architecture',
      note: 'Server runs on express/http',
      files: ['src/index.ts'],
      kind: 'note',
      by: 'claude',
    },
    currentFiles
  );

  assert.strictEqual(note1.topic, 'architecture');
  assert.strictEqual(note1.kind, 'note');
  assert.strictEqual(note1.by, 'claude');
  assert.ok(note1.id);

  // Test load
  const loaded = loadMemoryNotes(tmpDir);
  assert.strictEqual(loaded.length, 1);
  assert.strictEqual(loaded[0]!.id, note1.id);

  // Test validation: topic > 80 chars
  assert.throws(() => {
    appendMemoryNote(
      tmpDir,
      {
        topic: 'a'.repeat(81),
        note: 'Too long topic',
        kind: 'note',
      },
      currentFiles
    );
  }, /bad_args/);

  // Test validation: note > 4000 chars
  assert.throws(() => {
    appendMemoryNote(
      tmpDir,
      {
        topic: 'short topic',
        note: 'b'.repeat(4001),
        kind: 'note',
      },
      currentFiles
    );
  }, /bad_args/);

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Phase 6: Stale detection by file hash', async () => {
  const tmpDir = fs.mkdtempSync(path.join(process.cwd(), 'fixtures', 'test-stale-'));
  fs.mkdirSync(path.join(tmpDir, '.codebridge'), { recursive: true });

  const currentFiles = {
    'src/auth.ts': { hash: 'hash11111111' },
  };

  appendMemoryNote(
    tmpDir,
    {
      topic: 'auth',
      note: 'Uses token auth',
      files: ['src/auth.ts'],
      kind: 'note',
    },
    currentFiles
  );

  // Search when file hash is unchanged -> stale should be false
  let results = searchMemoryNotes(loadMemoryNotes(tmpDir), undefined, undefined, currentFiles);
  assert.strictEqual(results[0]?.stale, false);

  // Change file hash -> stale should be true
  const updatedFiles = {
    'src/auth.ts': { hash: 'hash22222222' },
  };
  results = searchMemoryNotes(loadMemoryNotes(tmpDir), undefined, undefined, updatedFiles);
  assert.strictEqual(results[0]?.stale, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Phase 6: Brief handling and compaction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(process.cwd(), 'fixtures', 'test-brief-'));
  fs.mkdirSync(path.join(tmpDir, '.codebridge'), { recursive: true });

  const currentFiles = {};

  appendMemoryNote(tmpDir, { topic: 'brief', note: 'Old brief summary', kind: 'brief' }, currentFiles);
  await new Promise(resolve => setTimeout(resolve, 10));
  const newerBrief = appendMemoryNote(tmpDir, { topic: 'brief', note: 'Newer brief summary', kind: 'brief' }, currentFiles);

  const notes = loadMemoryNotes(tmpDir);
  const latest = getLatestBrief(notes);
  assert.strictEqual(latest?.id, newerBrief.id);
  assert.strictEqual(latest?.note, 'Newer brief summary');

  compactMemory(tmpDir);
  const compacted = loadMemoryNotes(tmpDir);
  assert.strictEqual(compacted.length, 1);
  assert.strictEqual(compacted[0]?.id, newerBrief.id);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Phase 6: Snapshot and changesSince', async () => {
  const tmpDir = fs.mkdtempSync(path.join(process.cwd(), 'fixtures', 'test-snap-'));
  fs.mkdirSync(path.join(tmpDir, '.codebridge'), { recursive: true });

  const oldFiles = {
    'fileA.ts': '0123456789ab',
    'fileB.ts': '0123456789cd',
    'fileD.ts': '0123456789ef',
  };
  saveSnapshot(tmpDir, oldFiles);

  const currentFiles = {
    'fileA.ts': { hash: '0123456789ab' }, // unchanged
    'fileB.ts': { hash: 'hashB-edited' }, // edited
    'fileC.ts': { hash: 'hashC' }, // added
    // fileD deleted
  };

  const changes = changesSince(tmpDir, currentFiles);
  assert.deepStrictEqual(changes.added, ['fileC.ts']);
  assert.deepStrictEqual(changes.edited, ['fileB.ts']);
  assert.deepStrictEqual(changes.deleted, ['fileD.ts']);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Phase 6: save_plan non-overwrite and path restriction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(process.cwd(), 'fixtures', 'test-plan-'));

  const relPath = savePlan(tmpDir, 'Phase 6 Test Plan', '# Plan Content');
  assert.ok(relPath.startsWith('.planner/'));

  // Trying to save same plan title again should throw not_allowed
  assert.throws(() => {
    savePlan(tmpDir, 'Phase 6 Test Plan', '# Different Content');
  }, /not_allowed/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
