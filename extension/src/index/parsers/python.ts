import { tokenize } from './tokenizer.js';
import { SymbolDef, TodoItem, ParseResult } from './ts.js';

export function parsePython(content: string): ParseResult {
  const tokens = tokenize(content, 'python');
  const symbols: SymbolDef[] = [];
  const imports: string[] = [];
  const todos: TodoItem[] = [];

  for (const t of tokens) {
    if (t.type === 'comment') {
      const match = t.value.match(/(TODO|FIXME)[:\s]+(.+)/i);
      if (match) {
        todos.push({
          line: t.line,
          text: match[0].trim(),
        });
      }
    }
  }

  const codeText = tokens
    .map(t => (t.type === 'code' ? t.value : t.value.replace(/[^\n]/g, ' ')))
    .join('');

  const lines = codeText.split('\n');

  const importRegex = /^\s*(?:import\s+([a-zA-Z0-9_.,\s]+)|from\s+([a-zA-Z0-9_.]+)\s+import)/;
  const defRegex = /^(\s*)def\s+([a-zA-Z0-9_]+)\s*\(/;
  const classRegex = /^(\s*)class\s+([a-zA-Z0-9_]+)/;
  const assignRegex = /^([A-Z0-9_]+)\s*=/;

  let currentIndentLevel = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineStr = lines[idx]!;
    const lineNum = idx + 1;

    // Check imports
    const impMatch = lineStr.match(importRegex);
    if (impMatch) {
      const mod = impMatch[1] || impMatch[2];
      if (mod) {
        // clean up modules
        for (const m of mod.split(',')) {
          const trimmed = m.trim();
          if (trimmed && !imports.includes(trimmed)) {
            imports.push(trimmed);
          }
        }
      }
      continue;
    }

    // Check class
    const classMatch = lineStr.match(classRegex);
    if (classMatch) {
      const indent = classMatch[1]!.length;
      const name = classMatch[2]!;
      symbols.push({
        name,
        kind: 'class',
        line: lineNum,
        signature: lineStr.trim(),
      });
      continue;
    }

    // Check def
    const defMatch = lineStr.match(defRegex);
    if (defMatch) {
      const indent = defMatch[1]!.length;
      const name = defMatch[2]!;
      const kind = indent > 0 ? 'method' : 'function';
      symbols.push({
        name,
        kind,
        line: lineNum,
        signature: lineStr.trim(),
      });
      continue;
    }

    // Check module-level constants
    const assignMatch = lineStr.match(assignRegex);
    if (assignMatch && !lineStr.startsWith(' ') && !lineStr.startsWith('\t')) {
      symbols.push({
        name: assignMatch[1]!,
        kind: 'const',
        line: lineNum,
        signature: lineStr.trim(),
      });
    }
  }

  return { symbols, imports, todos };
}
