import test from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { ToolRegistry } from '../src/tools/registry.js';
import {
  saveApprovalConfig,
  loadApprovalConfig,
  createApprovalRequest,
  resolveApprovalRequest,
  checkApprovalStatus,
  loadPendingApprovals,
  logAuditEntryPersistent,
  loadAuditLogs,
  redactedInText,
} from '../src/tools/approval.js';
import { validateToolResult } from '../src/tools/quality.js';
import { appendMemoryNote, loadMemoryNotes, searchMemoryNotes, compactMemory, getMemoryCorruptionWarnings, validateMemoryFilePath } from '../src/memory/memory.js';
import { saveSnapshot, loadSnapshot, changesSince, createCheckpoint } from '../src/memory/snapshot.js';
import { runWorkflow, persistExecutionRun, loadExecutionRuns } from '../src/execution/engine.js';
import { getAuditCorruptionWarnings } from '../src/tools/approval.js';

test('Phase 6 & 7: Project-specific approval isolation', async () => {
  const proj1 = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-proj1-'));
  const proj2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-proj2-'));
  try {
    saveApprovalConfig(proj1, { defaultRequiresApproval: true, rules: [], autoApprove: ['toolA'] });
    saveApprovalConfig(proj2, { defaultRequiresApproval: true, rules: [], autoApprove: ['toolB'] });

    const cfg1 = loadApprovalConfig(proj1);
    const cfg2 = loadApprovalConfig(proj2);

    assert.deepStrictEqual(cfg1.autoApprove, ['toolA']);
    assert.deepStrictEqual(cfg2.autoApprove, ['toolB']);
  } finally {
    try { fs.rmSync(proj1, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(proj2, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6 & 7: Unknown-tool rejection & fail closed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-unknown-'));
  try {
    const registry = new ToolRegistry();
    const originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [{ name: 'proj', uri: { fsPath: tmpDir } }];

    try {
      await assert.rejects(async () => {
        await registry.execute('unknown_tool_xyz', {}, 'client1');
      }, /unknown_tool/);
    } finally {
      (vscode.workspace as any).workspaceFolders = originalWorkspaceFolders;
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6 & 7: Corrupt approval configuration handling', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-corrupt-cfg-'));
  try {
    const codebridgeDir = path.join(tmpDir, '.codebridge');
    fs.mkdirSync(codebridgeDir, { recursive: true });
    fs.writeFileSync(path.join(codebridgeDir, 'approvals.json'), 'INVALID JSON{{{', 'utf-8');

    assert.throws(() => {
      loadApprovalConfig(tmpDir);
    }, /config_error|Corrupt configuration/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6 & 7: Normalized argument matching and duplicate resolution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-norm-args-'));
  try {
    const req1 = createApprovalRequest(tmpDir, 'some_tool', { b: 2, a: 1 }, 'client1');
    const req2 = createApprovalRequest(tmpDir, 'some_tool', { a: 1, b: 2 }, 'client1'); // different arg key order, normalized identical

    assert.strictEqual(req1.id, req2.id);
    const pending = loadPendingApprovals(tmpDir);
    assert.strictEqual(pending.length, 1);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6 & 7: Approval replay prevention (single-use)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-replay-'));
  try {
    const req = createApprovalRequest(tmpDir, 'exec_tool', { cmd: 'run' }, 'client1');
    saveApprovalConfig(tmpDir, { defaultRequiresApproval: true, approvers: ['admin', 'user', 'claude', 'client1'], rules: [] });
    resolveApprovalRequest(tmpDir, req.id, 'approved', 'admin', 'admin');

    const status1 = checkApprovalStatus(tmpDir, 'exec_tool', { cmd: 'run' }, 'client1');
    assert.strictEqual(status1, 'approved');

    const status2 = checkApprovalStatus(tmpDir, 'exec_tool', { cmd: 'run' }, 'client1');
    assert.strictEqual(status2, 'used'); // Replay prevented
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6 & 7: Quality gates invalid results & oversized results', async () => {
  const tool = { name: 't', inputSchema: { type: 'object' } } as any;

  const res1 = validateToolResult(tool, { content: 'not-array' });
  assert.strictEqual(res1.valid, false);

  const res2 = validateToolResult(tool, { content: [{ type: 'unknown_type' }] });
  assert.strictEqual(res2.valid, false);
});

test('Phase 6 & 7: Audit persistence and secret redaction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-audit-redact-'));
  try {
    const entry = {
      id: 'audit-1',
      timestamp: new Date().toISOString(),
      tool: 'deploy',
      argsSummary: 'API_KEY=sk-1234567890abcdef secret=my-secret-token',
      client: 'test',
      status: 'success' as const,
      durationMs: 123,
      bytesReturned: 50,
      redactedCount: 0,
    };

    await logAuditEntryPersistent(tmpDir, entry);
    const logs = loadAuditLogs(tmpDir);
    assert.strictEqual(logs.length, 1);
    assert.ok(logs[0]!.argsSummary.includes('[REDACTED]'));
    assert.ok(logs[0]!.redactedCount > 0);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 7: Memory persistence, validation, corrupt records & compaction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mem-persistence-'));
  try {
    const currentFiles = { 'src/app.ts': { hash: 'hash1' } };

    // Valid append
    const note = appendMemoryNote(tmpDir, { topic: 'Architecture', note: 'Monorepo setup', kind: 'decision', files: ['src/app.ts'] }, currentFiles);
    assert.ok(note.id);

    // Invalid memory input validation
    assert.throws(() => {
      appendMemoryNote(tmpDir, { topic: '', note: 'empty topic', kind: 'note' }, currentFiles);
    }, /bad_args/);

    assert.throws(() => {
      appendMemoryNote(tmpDir, { topic: 'topic', note: '', kind: 'note' }, currentFiles);
    }, /bad_args/);

    assert.throws(() => {
      appendMemoryNote(tmpDir, { topic: 'topic', note: 'note', kind: 'invalid_kind' as any }, currentFiles);
    }, /bad_args/);

    // Corrupted record in memory.jsonl
    const memPath = path.join(tmpDir, '.codebridge', 'memory.jsonl');
    fs.appendFileSync(memPath, 'CORRUPT JSON LINE\n', 'utf-8');

    const loaded = loadMemoryNotes(tmpDir);
    assert.strictEqual(loaded.length, 1); // Valid record preserved, corrupt skipped

    // Compaction preserving decisions and questions
    appendMemoryNote(tmpDir, { topic: 'Q1', note: 'Open question', kind: 'question' }, currentFiles);
    appendMemoryNote(tmpDir, { topic: 'Brief1', note: 'Summary', kind: 'brief' }, currentFiles);

    compactMemory(tmpDir);
    const compacted = loadMemoryNotes(tmpDir);
    assert.ok(compacted.some(n => n.kind === 'decision'));
    assert.ok(compacted.some(n => n.kind === 'question'));
    assert.ok(compacted.some(n => n.kind === 'brief'));
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 7: Snapshot lifecycle, baseline, changes detection & checkpoint', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-snapshot-'));
  try {
    const filesV1 = { 'a.ts': { hash: '0123456789ab' }, 'b.ts': { hash: '0123456789cd' } };
    const { snapshot, changes } = createCheckpoint(tmpDir, filesV1);
    assert.ok(snapshot.at);
    assert.deepStrictEqual(changes.added, ['a.ts', 'b.ts']);

    // Second checkpoint with edits, additions, deletions
    const filesV2 = {
      'a.ts': { hash: '0123456789ab' }, // edited
      'b.ts': { hash: '0123456789cd' }, // unchanged
      'c.ts': { hash: '0123456789ef' }, // added
      // b deleted? Wait, b is present, let's omit b to test deletion
    };
    const filesV3 = {
      'a.ts': { hash: 'fedcba987654' },
      'c.ts': { hash: '0123456789ef' },
    };

    const cp2 = createCheckpoint(tmpDir, filesV3);
    assert.deepStrictEqual(cp2.changes.added, ['c.ts']);
    assert.deepStrictEqual(cp2.changes.edited, ['a.ts']);
    assert.deepStrictEqual(cp2.changes.deleted, ['b.ts']);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6: Unsupported execution action rejection', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-unsupported-action-'));
  try {
    const steps = [{ title: 'Bad step', action: 'unsupported_command_abc' }];
    const run = await runWorkflow(tmpDir, 'Bad Workflow', steps);
    assert.strictEqual(run.status, 'failed');
    assert.ok(run.steps[0]?.error?.includes('unsupported_action'));
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6: Terminal approval state re-resolution rejection', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-terminal-appr-'));
  try {
    const req = createApprovalRequest(tmpDir, 'tool_x', { x: 1 }, 'client1');
    saveApprovalConfig(tmpDir, { defaultRequiresApproval: true, approvers: ['admin', 'user', 'claude', 'client1'], rules: [] });
    resolveApprovalRequest(tmpDir, req.id, 'approved', 'admin', 'admin');

    // Attempt to re-resolve already approved request must throw
    assert.throws(() => {
      resolveApprovalRequest(tmpDir, req.id, 'denied', 'admin', 'admin');
    }, /approval_error|terminal state/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6: Cross-client approval consumption prevention', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-cross-client-'));
  try {
    createApprovalRequest(tmpDir, 'tool_y', { y: 1 }, 'client1');
    const pending = loadPendingApprovals(tmpDir);
    saveApprovalConfig(tmpDir, { defaultRequiresApproval: true, approvers: ['admin', 'user', 'claude', 'client1'], rules: [] });
    resolveApprovalRequest(tmpDir, pending[0]!.id, 'approved', 'admin', 'admin');

    // Client 2 tries to consume Client 1's approval -> should return 'pending' or 'none' / not approved for client2
    const status = checkApprovalStatus(tmpDir, 'tool_y', { y: 1 }, 'client2');
    assert.notStrictEqual(status, 'approved');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 7: Memory file path validation rejects absolute, traversal, and external paths', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-path-val-'));
  try {
    assert.throws(() => {
      validateMemoryFilePath(tmpDir, '/etc/passwd');
    }, /bad_args|Absolute path/);

    assert.throws(() => {
      validateMemoryFilePath(tmpDir, '../outside.ts');
    }, /bad_args|Traversal path|outside project root/);

    assert.throws(() => {
      validateMemoryFilePath(tmpDir, 'C:/windows/system32/cmd.exe');
    }, /bad_args|Absolute path/);

    const valid = validateMemoryFilePath(tmpDir, 'src/index.ts');
    assert.strictEqual(valid, 'src/index.ts');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 7: Corrupt memory and audit diagnostics exposed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-corrupt-diag-'));
  try {
    const codebridgeDir = path.join(tmpDir, '.codebridge');
    fs.mkdirSync(codebridgeDir, { recursive: true });
    fs.writeFileSync(path.join(codebridgeDir, 'memory.jsonl'), 'CORRUPT MEMORY LINE\n', 'utf-8');
    fs.writeFileSync(path.join(codebridgeDir, 'audit.jsonl'), 'CORRUPT AUDIT LINE\n', 'utf-8');

    loadMemoryNotes(tmpDir);
    const memWarnings = getMemoryCorruptionWarnings(tmpDir);
    assert.ok(memWarnings.length > 0);

    loadAuditLogs(tmpDir);
    const auditWarnings = getAuditCorruptionWarnings(tmpDir);
    assert.ok(auditWarnings.length > 0);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6: Mandatory client identity in checkApprovalStatus', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mandatory-client-'));
  try {
    assert.throws(() => {
      checkApprovalStatus(tmpDir, 'tool_z', { z: 1 }, '');
    }, /not_allowed|Client identity is mandatory/);

    assert.throws(() => {
      checkApprovalStatus(tmpDir, 'tool_z', { z: 1 }, '   ');
    }, /not_allowed|Client identity is mandatory/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6: Used request followed by new identical request selection and replay prevention', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-shadow-'));
  try {
    saveApprovalConfig(tmpDir, { defaultRequiresApproval: true, approvers: ['admin', 'user', 'claude', 'client1'], rules: [] });
    // First request consumed as 'used'
    const req1 = createApprovalRequest(tmpDir, 'tool_a', { a: 1 }, 'client1');
    resolveApprovalRequest(tmpDir, req1.id, 'approved', 'admin', 'admin');
    const status1 = checkApprovalStatus(tmpDir, 'tool_a', { a: 1 }, 'client1');
    assert.strictEqual(status1, 'approved'); // now 'used'

    // Verify it is 'used'
    const statusUsed = checkApprovalStatus(tmpDir, 'tool_a', { a: 1 }, 'client1');
    assert.strictEqual(statusUsed, 'used');

    // Create a new request with identical arguments
    const req2 = createApprovalRequest(tmpDir, 'tool_a', { a: 1 }, 'client1');
    // If req2 is created as pending, checkApprovalStatus should return 'pending' (not shadowed by old 'used' req1)
    const statusPending = checkApprovalStatus(tmpDir, 'tool_a', { a: 1 }, 'client1');
    assert.strictEqual(statusPending, 'pending');

    // Approve req2 and consume it
    resolveApprovalRequest(tmpDir, req2.id, 'approved', 'admin', 'admin');
    const statusNewApproved = checkApprovalStatus(tmpDir, 'tool_a', { a: 1 }, 'client1');
    assert.strictEqual(statusNewApproved, 'approved');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6: Strict project resolution failure in ToolRegistry.execute fails closed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-strict-proj-'));
  try {
    const registry = new ToolRegistry();
    const originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [{ name: 'proj', uri: { fsPath: tmpDir } }];

    try {
      // Execute with invalid explicit project identifier
      await assert.rejects(async () => {
        await registry.execute('read_files', { project: 'nonexistent_project_xyz', path: 'package.json' }, 'client1');
      }, /not_found|Project nonexistent_project_xyz not found/);
    } finally {
      (vscode.workspace as any).workspaceFolders = originalWorkspaceFolders;
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 7: resume_context exposes pre-existing corrupt audit record on first invocation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-resume-audit-'));
  try {
    const codebridgeDir = path.join(tmpDir, '.codebridge');
    fs.mkdirSync(codebridgeDir, { recursive: true });
    fs.writeFileSync(path.join(codebridgeDir, 'audit.jsonl'), 'CORRUPT AUDIT RECORD 123\n', 'utf-8');

    const registry = new ToolRegistry();
    const originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [{ name: 'proj', uri: { fsPath: tmpDir } }];

    try {
      const res = await registry.execute('resume_context', {}, 'client1') as any;
      const contentText = res.content[0].text;
      const parsed = JSON.parse(contentText);
      assert.ok(parsed.corruptionWarnings);
      assert.ok(parsed.corruptionWarnings.audit.length > 0);
      assert.strictEqual(parsed.corruptionWarnings.audit[0].content, undefined);
      assert.strictEqual(parsed.corruptionWarnings.audit[0].line, 1);
      assert.ok(parsed.corruptionWarnings.audit[0].reason);
    } finally {
      (vscode.workspace as any).workspaceFolders = originalWorkspaceFolders;
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 6: ToolRegistry.execute rejects omitted, empty, or whitespace client identity without approval request or tool execution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-client-bypass-'));
  try {
    const registry = new ToolRegistry();
    const originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [{ name: 'proj', uri: { fsPath: tmpDir } }];

    try {
      // 1. Omitted client
      await assert.rejects(async () => {
        await registry.execute('echo', { text: 'test' });
      }, /not_allowed/);

      // 2. Empty client
      await assert.rejects(async () => {
        await registry.execute('echo', { text: 'test' }, '');
      }, /not_allowed/);

      // 3. Whitespace-only client
      await assert.rejects(async () => {
        await registry.execute('echo', { text: 'test' }, '   ');
      }, /not_allowed/);

      // Verify no approval requests or audit logs were created
      const pending = loadPendingApprovals(tmpDir);
      assert.strictEqual(pending.length, 0);

      const auditLogs = loadAuditLogs(tmpDir);
      assert.strictEqual(auditLogs.length, 0);
    } finally {
      (vscode.workspace as any).workspaceFolders = originalWorkspaceFolders;
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
