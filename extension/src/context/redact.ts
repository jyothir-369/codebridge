export interface RedactionResult {
  text: string;
  redactedCount: number;
}

const PRIVATE_KEY_REGEX = /-----BEGIN[A-Z\s]+PRIVATE KEY-----[^]+?-----END[A-Z\s]+PRIVATE KEY-----/gs;
const AWS_KEY_REGEX = /\bAKIA[0-9A-Z]{16}\b/g;
const TOKEN_REGEX = /\b(sk-[a-zA-Z0-9-]{20,}|ghp_[a-zA-Z0-9]{36}|xox[bap]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z-_]{35})\b/g;
const SECRET_ASSIGNMENT_REGEX = /\b(password|secret|token|api_key|auth_token|client_secret)\s*[:=]\s*["']([^"'\s]{4,})["']/gi;

export function redactText(text: string): RedactionResult {
  let redactedCount = 0;
  let out = text;

  // 1. Private keys
  out = out.replace(PRIVATE_KEY_REGEX, (match) => {
    redactedCount++;
    return '-----BEGIN PRIVATE KEY-----\n[REDACTED]\n-----END PRIVATE KEY-----';
  });

  // 2. AWS keys
  out = out.replace(AWS_KEY_REGEX, () => {
    redactedCount++;
    return 'AKIA[REDACTED]';
  });

  // 3. Known tokens (sk-, ghp_, xox-, AIza)
  out = out.replace(TOKEN_REGEX, () => {
    redactedCount++;
    return '[REDACTED_TOKEN]';
  });

  // 4. Secret assignments in config/code
  out = out.replace(SECRET_ASSIGNMENT_REGEX, (match, key) => {
    redactedCount++;
    return `${key} = "[REDACTED]"`;
  });

  return {
    text: out,
    redactedCount,
  };
}

export function isForbiddenFilename(filename: string): boolean {
  const base = filename.split(/[/\\]/).pop() || filename;
  if (base.startsWith('.env') || base.startsWith('id_rsa')) {
    return true;
  }
  if (/\.(pem|key|p12|keystore)$/i.test(base)) {
    return true;
  }
  if (/(^|[/\\])secrets([/\\]|$)/i.test(filename)) {
    return true;
  }
  return false;
}
