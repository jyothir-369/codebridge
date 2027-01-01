import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as vscode from 'vscode';
import {
  normalizeWorkspaceRootPath,
  deriveWorkspaceIdFromCanonicalRoot,
} from '@codebridge/shared';
import {
  getCanonicalWorkspaceRoot,
  getEnabledProjects,
  getWorkspaceId,
} from '../src/workspace/projects.js';

test('Phase 1: Canonical root normalization (UNC, Windows, POSIX, aliases)', async (t) => {
  await t.test('UNC paths preserve their double-slash prefix', () => {
    assert.strictEqual(normalizeWorkspaceRootPath('\\\\server\\share\\repo'), '//server/share/repo');
    assert.strictEqual(normalizeWorkspaceRootPath('//server/share/repo'), '//server/share/repo');
    assert.strictEqual(normalizeWorkspaceRootPath('\\\\SERVER\\Share\\Repo\\'), '//server/share/repo');
    // Bare share root keeps the prefix.
    assert.strictEqual(normalizeWorkspaceRootPath('\\\\server\\share'), '//server/share');
    assert.strictEqual(normalizeWorkspaceRootPath('\\\\server\\share\\'), '//server/share');
    // Extra leading separators collapse but the UNC marker remains.
    assert.strictEqual(normalizeWorkspaceRootPath('///server/share/repo'), '//server/share/repo');
  });

  await t.test('UNC paths cannot collide with ordinary POSIX absolute paths', () => {
    const unc = normalizeWorkspaceRootPath('\\\\server\\share\\repo');
    const posix = normalizeWorkspaceRootPath('/server/share/repo');
    assert.notStrictEqual(unc, posix);
    assert.ok(unc.startsWith('//'));
    assert.ok(!posix.startsWith('//'));
    assert.notStrictEqual(
      deriveWorkspaceIdFromCanonicalRoot(unc),
      deriveWorkspaceIdFromCanonicalRoot(posix),
      'UNC and POSIX roots must not collide into one workspace id'
    );
  });

  await t.test('UNC normalization is deterministic, case-insensitive and dot-segment aware', () => {
    const forms = [
      '\\\\Server\\Share\\Repo',
      '//SERVER/SHARE/REPO',
      '\\\\server\\share\\sub\\..\\repo',
      '\\\\server\\share\\repo\\.\\',
    ];
    for (const f of forms) {
      assert.strictEqual(normalizeWorkspaceRootPath(f), '//server/share/repo', `form: ${f}`);
    }
    // `..` can never escape a UNC share root.
    assert.strictEqual(normalizeWorkspaceRootPath('\\\\server\\share\\..\\..\\x'), '//server/share/x');
  });

  await t.test('Windows drive roots and drive paths normalize correctly', () => {
    assert.strictEqual(normalizeWorkspaceRootPath('C:\\'), 'c:/');
    assert.strictEqual(normalizeWorkspaceRootPath('c:/'), 'c:/');
    assert.strictEqual(normalizeWorkspaceRootPath('C:\\\\'), 'c:/');
    assert.strictEqual(normalizeWorkspaceRootPath('C:\\Repo\\Sub\\'), 'c:/repo/sub');
    assert.strictEqual(normalizeWorkspaceRootPath('C:/Repo/./Sub/../Sub'), 'c:/repo/sub');
    assert.strictEqual(normalizeWorkspaceRootPath('C:\\Repo\\..\\Other'), 'c:/other');
    // Drive `..` cannot escape above the drive root.
    assert.strictEqual(normalizeWorkspaceRootPath('C:\\..\\x'), 'c:/x');
  });

  await t.test('POSIX roots preserve the leading slash and cannot escape root', () => {
    assert.strictEqual(normalizeWorkspaceRootPath('/'), '/');
    assert.strictEqual(normalizeWorkspaceRootPath('/tmp/proj/'), '/tmp/proj');
    assert.strictEqual(normalizeWorkspaceRootPath('/tmp/./a/../b'), '/tmp/b');
    assert.strictEqual(normalizeWorkspaceRootPath('/../../etc/passwd'), '/etc/passwd');
  });

  await t.test('Rejects empty or blank roots', () => {
    assert.throws(() => normalizeWorkspaceRootPath(''), /non-empty/i);
    assert.throws(() => normalizeWorkspaceRootPath('   '), /non-empty/i);
    assert.throws(() => normalizeWorkspaceRootPath(undefined as any), /non-empty/i);
  });

  await t.test('Equivalent canonical representations yield the same workspace id', () => {
    const root = '/srv/code/repo';
    const variants = ['/srv/code/repo', '/srv/code/repo/', '/srv/code/./repo', '/srv/code/other/../repo', '/srv//code///repo'];
    const ids = new Set(variants.map(v => deriveWorkspaceIdFromCanonicalRoot(normalizeWorkspaceRootPath(v))));
    assert.strictEqual(ids.size, 1, 'all equivalent POSIX forms must derive one id');
    assert.ok(root.length > 0);

    const winVariants = ['C:\\Repo', 'c:\\repo\\', 'C:/REPO', 'c:\\repo\\.'];
    const winIds = new Set(winVariants.map(v => deriveWorkspaceIdFromCanonicalRoot(normalizeWorkspaceRootPath(v))));
    assert.strictEqual(winIds.size, 1, 'all equivalent Windows forms must derive one id');
  });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-p1-canonical-'));
  const origFolders = (vscode.workspace as any).workspaceFolders;

  await t.test('getEnabledProjects uses one canonical root for id and advertised root', () => {
    const root = path.join(tmpRoot, 'advertised-root');
    fs.mkdirSync(root, { recursive: true });
    try {
      (vscode.workspace as any).workspaceFolders = [{ name: 'label', uri: { fsPath: root } }];
      const projects = getEnabledProjects();
      assert.strictEqual(projects.length, 1);
      const p = projects[0]!;
      // The advertised root must normalize to the root the id was derived from.
      assert.strictEqual(normalizeWorkspaceRootPath(p.rootPath), getCanonicalWorkspaceRoot(root));
      assert.strictEqual(p.id, deriveWorkspaceIdFromCanonicalRoot(getCanonicalWorkspaceRoot(root)));
    } finally {
      (vscode.workspace as any).workspaceFolders = origFolders;
    }
  });

  await t.test('A symlink alias advertises the canonical root and shares the real workspace id', () => {
    const real = path.join(tmpRoot, 'real-workspace');
    const link = path.join(tmpRoot, 'alias-workspace');
    fs.mkdirSync(real, { recursive: true });
    let linked = true;
    try {
      fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      linked = false;
    }
    try {
      if (!linked) return;
      assert.strictEqual(getWorkspaceId(link), getWorkspaceId(real));

      (vscode.workspace as any).workspaceFolders = [{ name: 'alias', uri: { fsPath: link } }];
      const viaAlias = getEnabledProjects()[0]!;

      (vscode.workspace as any).workspaceFolders = [{ name: 'real', uri: { fsPath: real } }];
      const viaReal = getEnabledProjects()[0]!;

      assert.strictEqual(viaAlias.id, viaReal.id, 'symlink alias must share the real workspace id');
      // The advertised authorization root must be the real path, not the alias,
      // because the id was derived from the real (canonical) path.
      assert.strictEqual(
        normalizeWorkspaceRootPath(viaAlias.rootPath),
        getCanonicalWorkspaceRoot(real),
        'advertised root must be canonical, not the symlink alias'
      );
      assert.notStrictEqual(
        normalizeWorkspaceRootPath(viaAlias.rootPath),
        getCanonicalWorkspaceRoot(link) === getCanonicalWorkspaceRoot(real) ? '' : normalizeWorkspaceRootPath(link)
      );
    } finally {
      (vscode.workspace as any).workspaceFolders = origFolders;
      try { if (linked) fs.rmSync(link, { recursive: true, force: true }); } catch {}
    }
  });

  await t.test('Trailing separators and case variants resolve to the same canonical root on the real filesystem', () => {
    const root = path.join(tmpRoot, 'case-sensitive');
    fs.mkdirSync(root, { recursive: true });
    const canonical = getCanonicalWorkspaceRoot(root);
    assert.strictEqual(getCanonicalWorkspaceRoot(root + path.sep), canonical);
    assert.strictEqual(getWorkspaceId(root + path.sep), getWorkspaceId(root));
    if (process.platform === 'win32') {
      assert.strictEqual(getCanonicalWorkspaceRoot(root.toUpperCase()), canonical);
    }
  });

  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});
