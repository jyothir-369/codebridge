import test from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { runWorkflow, loadExecutionRuns, persistExecutionRun } from '../src/execution/engine.js';
import { ToolRegistry } from '../src/tools/registry.js';

test('Phase 5 Execution Engine: genuine orchestration executes real workspace operations (file read, search)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-exec-genuine-'));
  try {
    // Create a sample file in the workspace
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'test-proj', version: '1.0.0' }), 'utf-8');

    const steps = [
      { title: 'Read package.json', action: 'read:package.json' },
      { title: 'Search code', action: 'search:version' },
    ];

    const run = await runWorkflow(tmpDir, 'Genuine Workflow', steps);

    assert.strictEqual(run.status, 'completed');
    assert.strictEqual(run.steps[0]?.status, 'success');
    assert.ok(run.steps[0]?.output?.includes('package.json'));
    assert.strictEqual(run.steps[1]?.status, 'success');

    const loaded = loadExecutionRuns(tmpDir);
    assert.strictEqual(loaded.length, 1);
    assert.strictEqual(loaded[0]?.status, 'completed');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 5 Execution Engine: plan validation failure when planPath is missing or invalid', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-exec-plan-'));
  try {
    const steps = [{ title: 'Check Plan', action: 'check_plan' }];

    await assert.rejects(async () => {
      await runWorkflow(tmpDir, 'Missing Plan Workflow', steps, '.planner/non-existent.md');
    }, /not_found/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 5 Execution Engine: persistence errors are correctly thrown and not ignored', () => {
  const invalidRoot = path.join(os.tmpdir(), 'non-existent-subpath-for-codebridge-12345');
  const dummyRun = {
    id: 'exec-test',
    title: 'Test',
    startedAt: new Date().toISOString(),
    status: 'completed' as const,
    steps: [],
  };

  // If persisting to an unwritable / impossible path throws persistence_error
  assert.throws(() => {
    // Force persistence failure by passing a path where directory creation fails or similar
    // Actually, fs.mkdirSync with recursive: true on os.tmpdir() succeeds, but if we pass a file path as rootRoot:
    const fileAsRoot = path.join(os.tmpdir(), 'dummy-file.txt');
    fs.writeFileSync(fileAsRoot, 'not-a-dir', 'utf-8');
    try {
      persistExecutionRun(fileAsRoot, dummyRun);
    } finally {
      try { fs.unlinkSync(fileAsRoot); } catch {}
    }
  }, /persistence_error/);
});

test('Phase 5 Execution Tools: execute_workflow and list_executions via ToolRegistry with genuine checks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-exec-tools-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'README.md'), '# Test Project', 'utf-8');
    const registry = new ToolRegistry();
    const originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [
      { name: 'exec-proj', uri: { fsPath: tmpDir } }
    ];

    try {
      const { saveApprovalConfig } = await import('../src/tools/approval.js');
      saveApprovalConfig(tmpDir, {
        defaultRequiresApproval: false,
        rules: [],
        autoApprove: ['execute_workflow', 'list_executions'],
      });

      const execRes = (await registry.execute('execute_workflow', {
        title: 'Registry Genuine Workflow',
        steps: [
          { title: 'Read README', action: 'read:README.md' }
        ]
      }, 'test-client')) as { content: Array<{ type: string; text: string }> };

      assert.ok(execRes);
      const runData = JSON.parse(execRes.content[0]!.text);
      assert.strictEqual(runData.status, 'completed');
      assert.strictEqual(runData.steps[0].status, 'success');

      const listRes = (await registry.execute('list_executions', {}, 'test-client')) as { content: Array<{ type: string; text: string }> };
      assert.ok(listRes);
      const listData = JSON.parse(listRes.content[0]!.text);
      assert.strictEqual(listData.count, 1);
      assert.strictEqual(listData.executions[0].title, 'Registry Genuine Workflow');
    } finally {
      (vscode.workspace as any).workspaceFolders = originalWorkspaceFolders;
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
