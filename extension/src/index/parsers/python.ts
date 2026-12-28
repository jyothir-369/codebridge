import { tokenize, stripCommentsAndStrings, stripCommentsOnly } from './tokenizer.js';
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

  const importContent = stripCommentsOnly(content, 'python');
  const importLines = importContent.split('\n');

  const codeContent = stripCommentsAndStrings(content, 'python');
  const lines = codeContent.split('\n');

  let minIndent = Infinity;
  for (const line of lines) {
    if (line.trim() === '') continue;
    const match = line.match(/^([ \t]*)/);
    if (match && match[1]) {
      minIndent = Math.min(minIndent, match[1].length);
    }
  }
  if (minIndent === Infinity) minIndent = 0;

  const adjustedLines = lines.map(line => {
    if (line.trim() === '') return line;
    return line.slice(minIndent);
  });

  const importRegex = /^\s*(?:import\s+([a-zA-Z0-9_.,\s]+)|from\s+([a-zA-Z0-9_.]+)\s+import)/;
  const defRegex = /^(\s*)def\s+([a-zA-Z0-9_]+)\s*\(/;
  const classRegex = /^(\s*)class\s+([a-zA-Z0-9_]+)/;
  const assignRegex = /^([A-Z0-9_]+)\s*=/;

  for (let idx = 0; idx < adjustedLines.length; idx++) {
    const lineNum = idx + 1;
    const impLineStr = importLines[idx] || '';
    const lineStr = adjustedLines[idx]!;

    // Check imports
    const impMatch = impLineStr.match(importRegex);
    if (impMatch) {
      const mod = impMatch[1] || impMatch[2];
      if (mod) {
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

    // Check module-level constants (indent === 0 in adjustedLines)
    const leadingWhitespaceMatch = lineStr.match(/^([ \t]*)/);
    const indent = leadingWhitespaceMatch ? leadingWhitespaceMatch[1]!.length : 0;
    if (indent === 0) {
      const assignMatch = lineStr.match(assignRegex);
      if (assignMatch) {
        symbols.push({
          name: assignMatch[1]!,
          kind: 'const',
          line: lineNum,
          signature: lineStr.trim(),
        });
      }
    }
  }

  return { symbols, imports, todos };
}
