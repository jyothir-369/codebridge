import { IndexStore } from './store.js';
import * as path from 'node:path';
import * as fs from 'node:fs';

export interface SymbolSearchOptions {
  name: string;
  kind?: string | undefined;
  references?: boolean | undefined;
}

export function findSymbol(projectRoot: string, store: IndexStore, options: SymbolSearchOptions) {
  const files = store.getAll();
  const results = [];
  const queryName = options.name.toLowerCase();

  for (const [relPath, entry] of Object.entries(files)) {
    for (const sym of entry.symbols) {
      const matchName = sym.name.toLowerCase();
      const nameMatches = matchName === queryName || matchName.includes(queryName);
      const kindMatches = !options.kind || sym.kind === options.kind;

      if (nameMatches && kindMatches) {
        const refList: Array<{ path: string; line: number }> = [];

        if (options.references) {
          for (const [otherPath, otherEntry] of Object.entries(files)) {
            if (otherEntry.imports && otherEntry.imports.some(imp => imp.includes(sym.name))) {
              refList.push({ path: otherPath, line: 1 });
            }
            try {
              const fullPath = path.join(projectRoot, otherPath);
              if (fs.existsSync(fullPath)) {
                const content = fs.readFileSync(fullPath, 'utf-8');
                const lines = content.split('\n');
                for (let i = 0; i < lines.length; i++) {
                  const line = lines[i]!;
                  const regex = new RegExp(`\\b${sym.name}\\b`);
                  if (regex.test(line)) {
                    if (otherPath !== relPath || i + 1 !== sym.line) {
                      refList.push({ path: otherPath, line: i + 1 });
                    }
                  }
                }
              }
            } catch {}
          }
        }

        results.push({
          name: sym.name,
          kind: sym.kind,
          path: relPath,
          line: sym.line,
          signature: sym.signature,
          references: options.references ? refList : undefined,
        });
      }
    }
  }

  return results;
}
