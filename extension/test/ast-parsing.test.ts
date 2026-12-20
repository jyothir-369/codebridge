import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { parseTS } from '../src/index/parsers/ts.js';
import { parsePython } from '../src/index/parsers/python.js';
import { Indexer } from '../src/index/indexer.js';
import { buildDependencyGraph } from '../src/index/dependency-graph.js';

test('AST TS Parser extracts all symbol kinds accurately', () => {
  const tsCode = `
    import { foo } from './foo';
    import bar = require('./bar');

    export interface User {
      id: string;
      name: string;
    }

    export type UserID = string;

    export enum Status {
      Active,
      Inactive
    }

    export const API_KEY = "secret";

    export class UserService {
      private client: any;
      constructor() {}

      public async getUser(id: UserID): Promise<User> {
        return { id, name: "Test" };
      }
    }

    export function helperFunc() {
      // TODO: implement helper
    }
  `;

  const parsed = parseTS(tsCode);
  assert.strictEqual(parsed.imports.includes('./foo'), true);
  assert.strictEqual(parsed.imports.includes('./bar'), true);
  assert.strictEqual(parsed.todos.length, 1);
  assert.strictEqual(parsed.todos[0]?.text.includes('TODO'), true);

  const kinds = parsed.symbols.map(s => s.kind);
  assert.ok(kinds.includes('interface'));
  assert.ok(kinds.includes('type'));
  assert.ok(kinds.includes('enum'));
  assert.ok(kinds.includes('const'));
  assert.ok(kinds.includes('class'));
  assert.ok(kinds.includes('method'));
  assert.ok(kinds.includes('function'));

  const userSym = parsed.symbols.find(s => s.name === 'UserService');
  assert.ok(userSym);
  assert.strictEqual(userSym.kind, 'class');

  const getMethod = parsed.symbols.find(s => s.name === 'getUser');
  assert.ok(getMethod);
  assert.strictEqual(getMethod.kind, 'method');
});

test('Python Parser extracts structural symbols and imports accurately', () => {
  const pyCode = `
    import sys
    from os import path, environ as env
    from collections import OrderedDict as OD

    MAX_RETRIES = 3

    class ServiceClient:
        def __init__(self, url):
            self.url = url

        def connect(self):
            # TODO: add retry logic
            pass

    def global_utility():
        return True
  `;

  const parsed = parsePython(pyCode);
  assert.strictEqual(parsed.imports.includes('sys'), true);
  assert.strictEqual(parsed.imports.includes('os'), true);
  assert.strictEqual(parsed.imports.includes('collections'), true);
  assert.strictEqual(parsed.todos.length, 1);

  const kinds = parsed.symbols.map(s => s.kind);
  assert.ok(kinds.includes('const'));
  assert.ok(kinds.includes('class'));
  assert.ok(kinds.includes('method'));
  assert.ok(kinds.includes('function'));

  const clientClass = parsed.symbols.find(s => s.name === 'ServiceClient');
  assert.ok(clientClass);
  assert.strictEqual(clientClass.kind, 'class');

  const connectMethod = parsed.symbols.find(s => s.name === 'connect');
  assert.ok(connectMethod);
  assert.strictEqual(connectMethod.kind, 'method');

  const utilFunc = parsed.symbols.find(s => s.name === 'global_utility');
  assert.ok(utilFunc);
  assert.strictEqual(utilFunc.kind, 'function');
});

test('Dependency Graph handles circular dependencies and unresolvable imports gracefully', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebridge-circ-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'a.ts'), 'import { b } from "./b";', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'b.ts'), 'import { a } from "./a"; import { ext } from "external-pkg";', 'utf-8');

    const indexer = new Indexer(tmpDir);
    await indexer.buildFullIndex();

    const graph = buildDependencyGraph(tmpDir, indexer.getStore());
    assert.ok(graph.nodes);
    assert.ok(graph.cycles.length > 0);
    assert.strictEqual(graph.isolated.length, 0);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});
