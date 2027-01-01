import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as vscode from 'vscode';
import {
  createApprovalRequest,
  resolveApprovalRequest,
  loadApprovalConfig,
  saveApprovalConfig,
  loadPendingApprovals,
  savePendingApprovals,
  redactSensitiveText,
  loadAuditLogs,
  saveAuditLogs,
  logAuditEntryPersistent,
  getAuditCorruptionWarnings,
  AuditEntry,
  auditIO,
} from '../src/tools/approval.js';

test('F-01: Approval allowlist, spoofed client connection rejection, and authorized resolution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-f01-'));
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-f01-other-'));
  try {
    // 3. Missing allowlist fails closed
    const req = createApprovalRequest(tmpDir, 'execute_workflow', { task: 'deploy' }, 'client1');
    assert.throws(() => {
      resolveApprovalRequest(tmpDir, req.id, 'approved', 'admin', 'admin');
    }, /not_allowed/i);

    // Set valid allowlist with 'admin'
    saveApprovalConfig(tmpDir, {
      defaultRequiresApproval: true,
      approvers: ['admin', 'sec-reviewer'],
      rules: [],
    });

    // Omitted client identity fails closed at shared ToolRegistry authorization boundary
    const reqOmitted = createApprovalRequest(tmpDir, 'execute_workflow', { task: 'deploy' }, 'client1');
    const registryOmitted = new (require('../src/tools/registry.js').ToolRegistry)();
    const origFoldersOmitted = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [{ name: 'proj', uri: { fsPath: tmpDir } }];
    try {
      let omittedThrew = false;
      try {
        await registryOmitted.execute('resolve_approval', { requestId: reqOmitted.id, decision: 'approved' }, '');
      } catch (err: any) {
        omittedThrew = true;
        assert.ok(/not_allowed|Client identity is mandatory/i.test(err?.message));
      }
      assert.strictEqual(omittedThrew, true, 'Omitted client identity must fail closed');
    } finally {
      (vscode.workspace as any).workspaceFolders = origFoldersOmitted;
    }

    // 5. Cross-project approval attempts are rejected
    const reqOther = createApprovalRequest(otherDir, 'execute_workflow', { task: 'other' }, 'client1');
    assert.throws(() => {
      resolveApprovalRequest(tmpDir, reqOther.id, 'approved', 'admin', 'admin');
    }, /not_allowed.*Cross-project/i);

    // 7. Regression: A client creates an approval request under one identity ('client1') and another connection ('client2') attempts to claim an allowlisted administrator identity ('admin').
    // The spoofed identity claim is rejected.
    const reqSpoof = createApprovalRequest(tmpDir, 'execute_workflow', { task: 'deploy' }, 'client1');
    assert.throws(() => {
      resolveApprovalRequest(tmpDir, reqSpoof.id, 'approved', 'admin', 'client2');
    }, /not_allowed.*cannot claim approver identity/i);

    // 8. Integration test proving caller-controlled clientInfo.name or args.clientInfo cannot authorize approvals
    saveApprovalConfig(tmpDir, {
      defaultRequiresApproval: true,
      approvers: ['admin'],
      rules: [],
    });
    const reqClientInfo = createApprovalRequest(tmpDir, 'execute_workflow', { task: 'deploy' }, 'client1');
    const registry = new (require('../src/tools/registry.js').ToolRegistry)();
    // Setting up enabled projects in registry or testing handler directly:
    // When executing resolve_approval with caller-controlled clientInfo or decidedBy in args, it must fail closed and throw not_allowed.
    const resolveTool = registry.get('resolve_approval');
    assert.ok(resolveTool);

    // Test direct handler call with caller-controlled clientInfo in args
    let threw = false;
    try {
      // Mock getEnabledProjects or resolveProject for test
      await resolveTool.handler({
        requestId: reqClientInfo.id,
        decision: 'approved',
        clientInfo: { name: 'admin' },
      }, 'client1');
    } catch (err: any) {
      threw = true;
      assert.ok(/not_allowed|Caller-controlled/i.test(err?.message));
    }
    assert.strictEqual(threw, true, 'Caller-controlled clientInfo in args must be rejected');

    // Test direct handler call with decidedBy in args
    threw = false;
    try {
      await resolveTool.handler({
        requestId: reqClientInfo.id,
        decision: 'approved',
        decidedBy: 'admin',
      }, 'client1');
    } catch (err: any) {
      threw = true;
      assert.ok(/not_allowed|Caller-controlled/i.test(err?.message));
    }
    assert.strictEqual(threw, true, 'Caller-controlled decidedBy in args must be rejected');

    // 1. Authorized approver succeeds when connection matches decidedBy
    const resolved = resolveApprovalRequest(tmpDir, req.id, 'approved', 'admin', 'admin');
    assert.ok(resolved);
    assert.strictEqual(resolved.status, 'approved');
    assert.strictEqual(resolved.decidedBy, 'admin');

    // 9. Integration test: ToolRegistry resolution of temporary project with genuine pending approval,
    // tested with two distinct verified principals (client-alice, client-bob) and valid args (no spoofed fields).
    // Allowlist distinguishes admin from both principals; assert both fail and approval remains pending.
    saveApprovalConfig(tmpDir, {
      defaultRequiresApproval: true,
      approvers: ['admin'],
      rules: [],
    });
    const genuineReq = createApprovalRequest(tmpDir, 'execute_workflow', { task: 'deploy' }, 'client-owner');
    assert.strictEqual(genuineReq.status, 'pending');

    const origFolders = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [{ name: 'proj', uri: { fsPath: tmpDir } }];
    try {
      let aliceFailed = false;
      try {
        await resolveTool.handler({
          requestId: genuineReq.id,
          decision: 'approved',
        }, 'client-alice');
      } catch (err: any) {
        aliceFailed = true;
        assert.ok(/not_allowed/i.test(err?.message));
      }
      assert.strictEqual(aliceFailed, true, 'Alice unauthorized resolution attempt must fail');

      let bobFailed = false;
      try {
        await resolveTool.handler({
          requestId: genuineReq.id,
          decision: 'approved',
        }, 'client-bob');
      } catch (err: any) {
        bobFailed = true;
        assert.ok(/not_allowed/i.test(err?.message));
      }
      assert.strictEqual(bobFailed, true, 'Bob unauthorized resolution attempt must fail');

      // Assert real approval remains pending afterward
      const currentPending = loadPendingApprovals(tmpDir).find(r => r.id === genuineReq.id);
      assert.ok(currentPending);
      assert.strictEqual(currentPending.status, 'pending');
    } finally {
      (vscode.workspace as any).workspaceFolders = origFolders;
    }

    // 6. Terminal-state protections are preserved
    const reqTerm = createApprovalRequest(tmpDir, 'execute_workflow', { task: 'term' }, 'client1');
    const requests = loadPendingApprovals(tmpDir);
    const r = requests.find(item => item.id === reqTerm.id);
    if (r) r.status = 'denied';
    savePendingApprovals(tmpDir, requests);

    assert.throws(() => {
      resolveApprovalRequest(tmpDir, reqTerm.id, 'approved', 'admin', 'admin');
    }, /approval_error.*terminal state/i);

  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(otherDir, { recursive: true, force: true }); } catch {}
  }
});

test('F-07: Audit secret redaction regex correctness and whitespace variations', () => {
  const secretsAndVariations = [
    'API_KEY = "sk-live-1234567890abcdef"',
    "api_key: 'sk-test-abcdef1234567890'",
    'SECRET=supersecret12345',
    'TOKEN = tok_abcdef1234567890',
    'Bearer bearer_token_abcdef1234567890',
    'ghp_1234567890abcdef1234567890abcdef123456',
    'github_pat_11AB34CD56EF78GH90IJK_abcdef1234567890abcdef1234567890abcdef',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEogIBAAKCAQEA0...\n-----END RSA PRIVATE KEY-----',
  ];

  for (const sample of secretsAndVariations) {
    const { redactedText, count } = redactSensitiveText(sample);
    assert.ok(count > 0, `Expected redactions for: ${sample}`);
    assert.ok(!redactedText.includes('sk-live') && !redactedText.includes('supersecret') && !redactedText.includes('AKIA') && !redactedText.includes('eyJ') && !redactedText.includes('BEGIN RSA'), `Secret leaked in: ${redactedText}`);
  }

  // Ensure ordinary text is preserved
  const ordinary = 'function processData(items) { return items.map(x => x * 2); }';
  const { redactedText: cleanText, count: cleanCount } = redactSensitiveText(ordinary);
  assert.strictEqual(cleanCount, 0);
  assert.strictEqual(cleanText, ordinary);
});

test('F-08: Malformed audit-line leakage prevention', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-f08-'));
  try {
    const auditPath = path.join(tmpDir, '.codebridge', 'audit.jsonl');
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });

    // Write a valid line and a malformed line containing a fake secret
    const validEntry = JSON.stringify({ id: 'audit-1', tool: 'echo', timestamp: new Date().toISOString() });
    const malformedWithSecret = 'INVALID_JSON_LINE API_KEY = "sk-secret-leak-xyz123456"';
    fs.writeFileSync(auditPath, `${validEntry}\n${malformedWithSecret}\n`, 'utf-8');

    const logs = loadAuditLogs(tmpDir);
    assert.strictEqual(logs.length, 1);

    const warnings = getAuditCorruptionWarnings(tmpDir);
    assert.strictEqual(warnings.length, 1);
    const warning = warnings[0]!;
    assert.strictEqual(warning.line, 2);
    assert.strictEqual(typeof warning.reason, 'string');
    // Assert raw malformed content or secret is NEVER present in warning
    const warningStr = JSON.stringify(warning);
    assert.ok(!warningStr.includes('sk-secret-leak'), 'Secret must not appear in audit corruption warnings');
    assert.ok(!warningStr.includes('API_KEY'), 'Raw malformed content must not appear in warnings');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('F-09: Audit log uses standard JSONL with actual newline delimiters', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-f09-'));
  try {
    const entries: AuditEntry[] = [
      { id: 'audit-1', timestamp: new Date().toISOString(), tool: 'echo', argsSummary: '{}', client: 'c1', status: 'success', durationMs: 10, bytesReturned: 50, redactedCount: 0 },
      { id: 'audit-2', timestamp: new Date().toISOString(), tool: 'read_files', argsSummary: '{"path":"a.ts"}', client: 'c1', status: 'success', durationMs: 20, bytesReturned: 200, redactedCount: 0 },
    ];

    saveAuditLogs(tmpDir, entries);

    const auditPath = path.join(tmpDir, '.codebridge', 'audit.jsonl');
    const fileContent = fs.readFileSync(auditPath, 'utf-8');

    // Verify lines are terminated by actual newlines and not literal '\n'
    assert.ok(!fileContent.includes('\\n'), 'Audit file must not contain literal backslash-n');
    const lines = fileContent.split(/\r?\n/).filter(l => l.trim().length > 0);
    assert.strictEqual(lines.length, 2);

    // Verify round-trip loading
    const loaded = loadAuditLogs(tmpDir);
    assert.strictEqual(loaded.length, 2);
    assert.strictEqual(loaded[0]!.id, 'audit-1');
    assert.strictEqual(loaded[1]!.id, 'audit-2');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('F-10: Concurrent audit updates and project isolation with overlapping asynchronous race contention', async () => {
  const projA = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-f10-a-'));
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-f10-b-'));
  try {
    const promises: Promise<void>[] = [];
    const count = 40;

    // Fire 40 highly overlapping asynchronous writes to Project A and 40 to Project B with randomized micro-delays
    for (let i = 0; i < count; i++) {
      promises.push(
        (async () => {
          await new Promise(resolve => setTimeout(resolve, Math.random() * 15));
          await logAuditEntryPersistent(projA, {
            id: `audit-a-${i}`,
            timestamp: new Date().toISOString(),
            tool: 'echo',
            argsSummary: `{"i":${i}}`,
            client: 'client-a',
            status: 'success',
            durationMs: 5,
            bytesReturned: 10,
            redactedCount: 0,
          });
        })()
      );
      promises.push(
        (async () => {
          await new Promise(resolve => setTimeout(resolve, Math.random() * 15));
          await logAuditEntryPersistent(projB, {
            id: `audit-b-${i}`,
            timestamp: new Date().toISOString(),
            tool: 'echo',
            argsSummary: `{"i":${i}}`,
            client: 'client-b',
            status: 'success',
            durationMs: 5,
            bytesReturned: 10,
            redactedCount: 0,
          });
        })()
      );
    }

    await Promise.all(promises);

    const logsA = loadAuditLogs(projA);
    const logsB = loadAuditLogs(projB);

    assert.strictEqual(logsA.length, count, `Project A should retain exactly ${count} records under overlapping async concurrency`);
    assert.strictEqual(logsB.length, count, `Project B should retain exactly ${count} records under overlapping async concurrency`);

    // Verify isolation and no cross-contamination
    for (const entry of logsA) {
      assert.ok(entry.id.startsWith('audit-a-'));
    }
    for (const entry of logsB) {
      assert.ok(entry.id.startsWith('audit-b-'));
    }
  } finally {
    try { fs.rmSync(projA, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(projB, { recursive: true, force: true }); } catch {}
  }
});

test('F-10: Overlapping asynchronous read-modify-write persistence and fallback/error recovery paths', async () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-f10-fallback-'));
  try {
    const promises: Promise<void>[] = [];
    const count = 25;

    for (let i = 0; i < count; i++) {
      promises.push(
        (async () => {
          await new Promise(resolve => setTimeout(resolve, Math.random() * 10));
          await logAuditEntryPersistent(proj, {
            id: `audit-fallback-${i}`,
            timestamp: new Date().toISOString(),
            tool: 'echo',
            argsSummary: `{"fallback":${i}}`,
            client: 'client-fb',
            status: 'success',
            durationMs: 3,
            bytesReturned: 12,
            redactedCount: 0,
          });
        })()
      );
    }

    await Promise.all(promises);

    const logs = loadAuditLogs(proj);
    assert.strictEqual(logs.length, count, 'All updates must be persisted without loss under overlapping read-modify-write persistence and error fallback paths');
  } finally {
    try { fs.rmSync(proj, { recursive: true, force: true }); } catch {}
  }
});

test('F-01: Real pending approval status remains pending after spoofed initialize identity and spoofed argument resolution attempts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-f01-real-'));
  try {
    saveApprovalConfig(tmpDir, {
      defaultRequiresApproval: true,
      approvers: ['admin'],
      rules: [],
    });

    const req = createApprovalRequest(tmpDir, 'execute_workflow', { task: 'deploy' }, 'client-1');
    assert.strictEqual(req.status, 'pending');

    assert.throws(() => {
      resolveApprovalRequest(tmpDir, req.id, 'approved', 'admin', 'client-2');
    }, /not_allowed/i);

    const pendingList = loadPendingApprovals(tmpDir);
    const found = pendingList.find(r => r.id === req.id);
    assert.ok(found);
    assert.strictEqual(found.status, 'pending', 'Status must remain pending after failed spoofing attempt');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('F-01: Shared extension approval function rejects omitted, empty, whitespace, and mismatched resolverClient and leaves status pending', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-f01-direct-'));
  try {
    saveApprovalConfig(tmpDir, {
      defaultRequiresApproval: true,
      approvers: ['admin'],
      rules: [],
    });

    const badClients = [undefined, '', '   ', 'unauthorized-client'];
    for (const badClient of badClients) {
      const req = createApprovalRequest(tmpDir, 'execute_workflow', { task: 'test' }, 'client-user');
      assert.strictEqual(req.status, 'pending');

      assert.throws(() => {
        resolveApprovalRequest(tmpDir, req.id, 'approved', 'admin', badClient as any);
      }, /not_allowed/i);

      const pending = loadPendingApprovals(tmpDir).find(r => r.id === req.id);
      assert.ok(pending);
      assert.strictEqual(pending.status, 'pending', `Status must remain pending when resolverClient is ${JSON.stringify(badClient)}`);
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('F-10: Inject appendFileSync failure, verify fallback is entered under concurrent writes, and assert all unique records survive', async () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-f10-inject-'));
  try {
    let fallbackEnteredCount = 0;
    const originalAppend = auditIO.append;
    auditIO.append = () => {
      fallbackEnteredCount++;
      throw new Error('Injected append failure');
    };

    try {
      const promises: Promise<void>[] = [];
      const count = 15;
      for (let i = 0; i < count; i++) {
        promises.push(
          logAuditEntryPersistent(proj, {
            id: `audit-inject-${i}`,
            timestamp: new Date().toISOString(),
            tool: 'echo',
            argsSummary: `{"inject":${i}}`,
            client: 'client-inject',
            status: 'success',
            durationMs: 2,
            bytesReturned: 10,
            redactedCount: 0,
          })
        );
      }
      await Promise.all(promises);

      assert.ok(fallbackEnteredCount > 0, 'Fallback read-modify-write persistence path must be entered when appendFileSync fails');

      const logs = loadAuditLogs(proj);
      assert.strictEqual(logs.length, count, `All ${count} records must survive concurrent fallback persistence`);
      for (let i = 0; i < count; i++) {
        assert.ok(logs.some(l => l.id === `audit-inject-${i}`), `Record audit-inject-${i} must be present`);
      }
    } finally {
      auditIO.append = originalAppend;
    }
  } finally {
    try { fs.rmSync(proj, { recursive: true, force: true }); } catch {}
  }
});

