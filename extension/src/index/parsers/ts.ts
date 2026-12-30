import { tokenize, stripCommentsOnly, Token } from './tokenizer.js';

export interface SymbolDef {
  name: string;
  kind: 'function' | 'class' | 'method' | 'interface' | 'type' | 'enum' | 'const' | 'import';
  line: number;
  signature: string;
}

export interface TodoItem {
  line: number;
  text: string;
}

export interface ParseResult {
  symbols: SymbolDef[];
  imports: string[];
  todos: TodoItem[];
}

export function parseTS(content: string): ParseResult {
  const tokens = tokenize(content, 'ts');
  const symbols: SymbolDef[] = [];
  const imports: string[] = [];
  const todos: TodoItem[] = [];

  const codeContent = stripCommentsOnly(content, 'ts');
  const rawLines = codeContent.split('\n');
  const importRegexRaw = /(?:import\s+(?:[\w*\s{},]+from\s+)?['"]([^'"]+)['"]|import\s*\(['"]([^'"]+)['"]\)|const\s+[\w\s{},]+\s*=\s*require\(['"]([^'"]+)['"]\)|import\s+[a-zA-Z0-9_$]+\s*=\s*require\(['"]([^'"]+)['"]\))/;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx]!;
    if (line.trim().startsWith('declare module')) {
      continue;
    }
    const match = line.match(importRegexRaw);
    if (match) {
      const p = match[1] || match[2] || match[3] || match[4];
      if (p && !imports.includes(p)) {
        imports.push(p);
      }
    }
  }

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

  const functionRegex = /^\s*(?:export\s+)?(?:async\s+)?function\s+([a-zA-Z0-9_$]+)\s*\(/;
  const constFuncRegex = /^\s*(?:export\s+)?const\s+([a-zA-Z0-9_$]+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[a-zA-Z0-9_$]+)\s*=>/;
  const classRegex = /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([a-zA-Z0-9_$]+)/;
  const interfaceRegex = /^\s*(?:export\s+)?interface\s+([a-zA-Z0-9_$]+)/;
  const typeRegex = /^\s*(?:export\s+)?type\s+([a-zA-Z0-9_$]+)\s*=/;
  const enumRegex = /^\s*(?:export\s+)?enum\s+([a-zA-Z0-9_$]+)/;
  const constRegex = /^\s*(?:export\s+)?const\s+([a-zA-Z0-9_$]+)\s*(?::|=)/;
  const methodRegex = /^\s*(?:public|private|protected|static|async|\s)*\s*([a-zA-Z0-9_$]+)\s*\([^)]*\)\s*(?::\s*[^{]+)?\s*\{/;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineStr = lines[idx]!;
    const lineNum = idx + 1;

    // Check class
    const classMatch = lineStr.match(classRegex);
    if (classMatch) {
      symbols.push({
        name: classMatch[1]!,
        kind: 'class',
        line: lineNum,
        signature: lineStr.trim(),
      });
      continue;
    }

    // Check function
    const fnMatch = lineStr.match(functionRegex) || lineStr.match(constFuncRegex);
    if (fnMatch) {
      symbols.push({
        name: fnMatch[1]!,
        kind: 'function',
        line: lineNum,
        signature: lineStr.trim(),
      });
      continue;
    }

    // Check interface
    const intMatch = lineStr.match(interfaceRegex);
    if (intMatch) {
      symbols.push({
        name: intMatch[1]!,
        kind: 'interface',
        line: lineNum,
        signature: lineStr.trim(),
      });
      continue;
    }

    // Check type
    const typeMatch = lineStr.match(typeRegex);
    if (typeMatch) {
      symbols.push({
        name: typeMatch[1]!,
        kind: 'type',
        line: lineNum,
        signature: lineStr.trim(),
      });
      continue;
    }

    // Check enum
    const enumMatch = lineStr.match(enumRegex);
    if (enumMatch) {
      symbols.push({
        name: enumMatch[1]!,
        kind: 'enum',
        line: lineNum,
        signature: lineStr.trim(),
      });
      continue;
    }

    // Check const
    const constMatch = lineStr.match(constRegex);
    if (constMatch) {
      symbols.push({
        name: constMatch[1]!,
        kind: 'const',
        line: lineNum,
        signature: lineStr.trim(),
      });
      continue;
    }

    // Check method
    const methodMatch = lineStr.match(methodRegex);
    if (methodMatch && !lineStr.trim().startsWith('if') && !lineStr.trim().startsWith('for') && !lineStr.trim().startsWith('while') && !lineStr.trim().startsWith('switch')) {
      const name = methodMatch[1]!;
      if (!['if', 'for', 'while', 'switch', 'catch', 'function'].includes(name)) {
        symbols.push({
          name,
          kind: 'method',
          line: lineNum,
          signature: lineStr.trim(),
        });
      }
    }
  }

  return { symbols, imports, todos };
}
