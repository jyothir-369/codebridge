import test from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { savePlan } from '../src/memory/planner.js';
import { generateProgressReport } from '../src/memory/milestones.js';

test('Phase 4 Planning: save_plan creates plan and refuses overwrites', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-plan-'));
  try {
    const relPath = savePlan(tmpDir, 'Phase 4 Test Roadmap', '# Phase 4 Plan\nDetails here.');
    assert.ok(relPath.startsWith('.planner/'));
    assert.ok(relPath.endsWith('-phase-4-test-roadmap.md'));

    const fullPath = path.join(tmpDir, relPath);
    assert.strictEqual(fs.existsSync(fullPath), true);
    assert.strictEqual(fs.readFileSync(fullPath, 'utf-8'), '# Phase 4 Plan\nDetails here.');

    // Attempt overwrite -> should throw not_allowed
    assert.throws(() => {
      savePlan(tmpDir, 'Phase 4 Test Roadmap', '# Different content');
    }, /not_allowed/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 4 Progress: generateProgressReport with milestones.md', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-milestones-'));
  try {
    const plannerDir = path.join(tmpDir, '.planner');
    fs.mkdirSync(plannerDir, { recursive: true });
    fs.writeFileSync(
      path.join(plannerDir, 'milestones.md'),
      `## Core Architecture\n- src/core/*.ts\n## Extension Tools\n- extension/src/tools/*.ts\n`,
      'utf-8'
    );

    const codeIndex = {
      files: {
        'src/core/router.ts': { symbols: [{ name: 'router' }], todos: [] },
        'extension/src/tools/registry.ts': { symbols: [{ name: 'ToolRegistry' }, { name: 'execute' }], todos: [{ text: 'TODO: fix' }] },
        'unmatched/file.ts': { symbols: [], todos: [] },
      },
    };

    const reportJson = generateProgressReport(tmpDir, codeIndex as any);
    const parsed = JSON.parse(reportJson);

    assert.strictEqual(parsed.source, 'milestones.md');
    assert.strictEqual(parsed.milestones.length, 2);

    const coreMilestone = parsed.milestones.find((m: any) => m.title === 'Core Architecture');
    assert.ok(coreMilestone);
    assert.deepStrictEqual(coreMilestone.evidence.filesFound, ['src/core/router.ts']);
    assert.strictEqual(coreMilestone.evidence.symbolsCount, 1);

    const toolsMilestone = parsed.milestones.find((m: any) => m.title === 'Extension Tools');
    assert.ok(toolsMilestone);
    assert.deepStrictEqual(toolsMilestone.evidence.filesFound, ['extension/src/tools/registry.ts']);
    assert.strictEqual(toolsMilestone.evidence.symbolsCount, 2);
    assert.strictEqual(toolsMilestone.evidence.todosCount, 1);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Phase 4 Progress: generateProgressReport falls back to modules when milestones.md absent', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-modules-'));
  try {
    const codeIndex = {
      files: {
        'src/index.ts': { symbols: [{ name: 'main' }], todos: [] },
        'relay/server.ts': { symbols: [{ name: 'serve' }], todos: [] },
      },
    };

    const reportJson = generateProgressReport(tmpDir, codeIndex as any);
    const parsed = JSON.parse(reportJson);

    assert.strictEqual(parsed.source, 'modules');
    assert.ok(Array.isArray(parsed.modules));
    assert.strictEqual(parsed.totalFiles, 2);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
