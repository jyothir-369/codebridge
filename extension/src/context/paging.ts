import { PAGE_BYTES } from '@codebridge/shared';

export interface Cursor {
  path: string;
  offset: number;
  line: number;
}

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

export function decodeCursor(token: string): Cursor | null {
  try {
    const json = Buffer.from(token, 'base64url').toString('utf8');
    const obj = JSON.parse(json);
    if (typeof obj.path === 'string' && typeof obj.offset === 'number' && typeof obj.line === 'number') {
      return obj;
    }
    return null;
  } catch {
    return null;
  }
}

export interface PagedResult {
  content: string;
  nextCursor?: string;
  totalBytes: number;
  hasMore: boolean;
}

export function readPage(fullText: string, filePath: string, startOffset: number = 0, startLine: number = 1): PagedResult {
  const buffer = Buffer.from(fullText, 'utf8');
  if (startOffset >= buffer.length) {
    return {
      content: '',
      totalBytes: buffer.length,
      hasMore: false,
    };
  }

  const endOffset = Math.min(startOffset + PAGE_BYTES, buffer.length);
  const chunkBuf = buffer.subarray(startOffset, endOffset);
  const content = chunkBuf.toString('utf8');

  // Count lines in chunk to compute next line number
  const linesInChunk = content.split(/\r?\n/).length - 1;
  const nextLine = startLine + Math.max(0, linesInChunk);

  const hasMore = endOffset < buffer.length;
  const result: PagedResult = {
    content,
    totalBytes: buffer.length,
    hasMore,
  };

  if (hasMore) {
    result.nextCursor = encodeCursor({
      path: filePath,
      offset: endOffset,
      line: nextLine,
    });
  }

  return result;
}

export function readLineRange(fullText: string, startLine: number, endLine: number): string {
  const lines = fullText.split(/\r?\n/);
  const start = Math.max(0, startLine - 1);
  const end = Math.min(lines.length, endLine);
  return lines.slice(start, end).join('\n');
}
