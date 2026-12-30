import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { parseTS } from '../src/index/parsers/ts.js';
import { parsePython } from '../src/index/parsers/python.js';
import { Indexer } from '../src/index/indexer.js';
import { buildDependencyGraph } from '../src/index/dependency-graph.js';

test('Regression: Python multiline and relative imports parsing', () => {
  const pyCode = `
    from .local import (
        foo,
        bar as baz,
    )
    from ..parent.module import item
  `;

  const parsed = parsePython(pyCode);
  assert.ok(parsed.imports.some(imp => imp.includes('.local')));
  assert.ok(parsed.imports.some(imp => imp.includes('..parent.module')));
});

test('Regression: TypeScript arrow functions and accessors classification', () => {
  const tsCode = `
    export const myArrowFunc = (x: number) => x * 2;
    export class PropClass {
      private _val = 0;
      get val() { return this._val; }
      set val(v: number) { this._val = v; }
    }
  `;

  const parsed = parseTS(tsCode);
  const arrowSym = parsed.symbols.find(s => s.name === 'myArrowFunc');
  assert.ok(arrowSym);
  assert.strictEqual(arrowSym.kind, 'function');

  const getSym = parsed.symbols.find(s => s.name === 'val' && s.signature.startsWith('get'));
  assert.ok(getSym);
  assert.strictEqual(getSym.kind, 'method');

  const setSym = parsed.symbols.find(s => s.name === 'val' && s.signature.startsWith('set'));
  assert.ok(setSym);
  assert.strictEqual(setSym.kind, 'method');
});

test('Regression: TypeScript path aliases and paginated dependency graph', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-reg-'));
  try {
    const srcDir = path.join(tmpDir, 'src');
    const compDir = path.join(srcDir, 'components');
    fs.mkdirSync(compDir, { recursive: true });

    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['src/*']
        }
      }
    }), 'utf-8');

    fs.writeFileSync(path.join(srcDir, 'app.ts'), 'import { Button } from "@/components/button";', 'utf-8');
    fs.writeFileSync(path.join(compDir, 'button.ts'), 'export const Button = () => {};', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();

    const graph = buildDependencyGraph(tmpDir, indexer.getStore(), { limit: 1, offset: 0 });
    assert.strictEqual(graph.totalNodes, 3); // tsconfig.json, src/app.ts, src/components/button.ts
    assert.strictEqual(Object.keys(graph.nodes).length, 1); // limited to 1
    assert.strictEqual(graph.nextOffset, 1);

    const appNode = graph.nodes['src/app.ts'] || Object.values(graph.nodes)[0];
    if (appNode && appNode.path === 'src/app.ts') {
      assert.ok(appNode.resolvedImports.includes('src/components/button.ts'));
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});
