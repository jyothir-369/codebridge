import { tokenize } from './tokenizer.js';
import { SymbolDef, TodoItem, ParseResult } from './ts.js';

export function parseGeneric(content: string): ParseResult {
  const tokens = tokenize(content, 'generic');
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
  const genericRegex = /\b(function|def|class|func|fn)\s+([a-zA-Z0-9_]+)/;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineStr = lines[idx]!;
    const lineNum = idx + 1;
    const match = lineStr.match(genericRegex);
    if (match) {
      symbols.push({
        name: match[2]!,
        kind: match[1] === 'class' ? 'class' : 'function',
        line: lineNum,
        signature: lineStr.trim(),
      });
    }
  }

  return { symbols, imports, todos };
}
