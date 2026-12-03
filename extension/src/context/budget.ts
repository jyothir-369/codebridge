import { TOOL_RESPONSE_MAX } from '@codebridge/shared';

export interface BudgetResult {
  text: string;
  truncated: boolean;
  nextCursor?: string;
}

export function enforceBudget(text: string, nextCursor?: string): BudgetResult {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= TOOL_RESPONSE_MAX) {
    const res: BudgetResult = {
      text,
      truncated: false,
    };
    if (nextCursor !== undefined) {
      res.nextCursor = nextCursor;
    }
    return res;
  }

  // Truncate to TOOL_RESPONSE_MAX
  const truncatedBuf = buf.subarray(0, TOOL_RESPONSE_MAX);
  let truncatedText = truncatedBuf.toString('utf8');

  // Avoid cutting in the middle of a multi-byte character or line
  const lastNewline = truncatedText.lastIndexOf('\n');
  if (lastNewline > TOOL_RESPONSE_MAX * 0.8) {
    truncatedText = truncatedText.substring(0, lastNewline + 1);
  }

  const notice = `\n[TRUNCATED: Response exceeded TOOL_RESPONSE_MAX (${TOOL_RESPONSE_MAX} bytes). Use cursor to fetch remainder.]`;
  const res: BudgetResult = {
    text: truncatedText + notice,
    truncated: true,
  };
  if (nextCursor !== undefined) {
    res.nextCursor = nextCursor;
  }
  return res;
}
