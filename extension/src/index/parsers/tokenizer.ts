export interface Token {
  type: 'code' | 'string' | 'comment';
  value: string;
  line: number;
}

/**
 * Robust tokenizer for JS/TS and Python source code.
 * Separates code, strings (including template literals and Python triple quotes),
 * and comments (//, #, /* ... * /, and Python ''' / """), tracking line numbers.
 */
export function tokenize(text: string, lang: 'ts' | 'python' | 'generic'): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let i = 0;
  const len = text.length;

  let currentType: 'code' | 'string' | 'comment' = 'code';
  let currentValue = '';
  let stringQuote = '';
  let isTriple = false;
  let inComment = false;
  let commentType: '//' | '/*' | '#' = '//';

  function flush(toType: 'code' | 'string' | 'comment') {
    if (currentValue) {
      tokens.push({ type: currentType, value: currentValue, line });
      currentValue = '';
    }
    currentType = toType;
  }

  while (i < len) {
    const char = text[i]!;
    const nextChar = text[i + 1] || '';
    const next3 = text.slice(i, i + 3);

    if (currentType === 'code') {
      // Check for comments
      if (lang === 'python') {
        if (char === '#') {
          flush('comment');
          commentType = '#';
          currentValue += char;
          i++;
          continue;
        }
        if (next3 === '"""' || next3 === "'''") {
          flush('comment');
          commentType = '/*';
          isTriple = true;
          stringQuote = next3;
          currentValue += next3;
          i += 3;
          continue;
        }
      } else {
        // TS / JS / Generic
        if (char === '/' && nextChar === '/') {
          flush('comment');
          commentType = '//';
          currentValue += '//';
          i += 2;
          continue;
        }
        if (char === '/' && nextChar === '*') {
          flush('comment');
          commentType = '/*';
          currentValue += '/*';
          i += 2;
          continue;
        }
      }

      // Check for strings
      if (char === '"' || char === "'" || (lang !== 'python' && char === '`')) {
        flush('string');
        stringQuote = char;
        isTriple = false;
        currentValue += char;
        i++;
        continue;
      }

      currentValue += char;
      if (char === '\n') {
        line++;
      }
      i++;
    } else if (currentType === 'comment') {
      currentValue += char;
      if (char === '\n') {
        line++;
      }
      i++;
      if (commentType === '//' && char === '\n') {
        flush('code');
      } else if (commentType === '#' && char === '\n') {
        flush('code');
      } else if (commentType === '/*') {
        if (isTriple && currentValue.endsWith(stringQuote)) {
          flush('code');
          isTriple = false;
        } else if (!isTriple && char === '/' && text[i - 2] === '*') {
          flush('code');
        }
      }
    } else if (currentType === 'string') {
      currentValue += char;
      if (char === '\n') {
        line++;
      }
      // Handle escape sequences in strings
      if (char === '\\' && i + 1 < len) {
        currentValue += text[i + 1];
        i += 2;
        if (text[i - 1] === '\n') line++;
        continue;
      }
      if (!isTriple && char === stringQuote) {
        flush('code');
      } else if (isTriple && currentValue.endsWith(stringQuote)) {
        flush('code');
        isTriple = false;
      }
      i++;
    }
  }

  if (currentValue) {
    tokens.push({ type: currentType, value: currentValue, line });
  }

  return tokens;
}

export function stripCommentsAndStrings(text: string, lang: 'ts' | 'python' | 'generic'): string {
  const tokens = tokenize(text, lang);
  return tokens
    .map(t => {
      if (t.type === 'code') return t.value;
      return t.value.replace(/[^\n]/g, ' ');
    })
    .join('');
}

export function stripCommentsOnly(text: string, lang: 'ts' | 'python' | 'generic'): string {
  const tokens = tokenize(text, lang);
  return tokens
    .map(t => {
      if (t.type === 'comment') {
        return t.value.replace(/[^\n]/g, ' ');
      }
      return t.value;
    })
    .join('');
}
