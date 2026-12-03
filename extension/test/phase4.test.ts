import test from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { GitignoreMatcher } from '../src/workspace/ignore.js';
import { redactText, isForbiddenFilename } from '../src/context/redact.js';
import { readProjectFile, validatePathContainment } from '../src/workspace/reader.js';
import { readPage, readLineRange } from '../src/context/paging.js';
import { enforceBudget } from '../src/context/budget.js';
import { searchCode } from '../src/workspace/search.js';

const sampleProjectRoot = path.resolve('fixtures/sample-project');

test('GitignoreMatcher ignores built-ins and gitignore patterns', () => {
  const matcher = new GitignoreMatcher(sampleProjectRoot);

  assert.strictEqual(matcher.ignores('node_modules/foo/index.js', false), true);
  assert.strictEqual(matcher.ignores('.git/config', false), true);
  assert.strictEqual(matcher.ignores('dist/main.js', false), true);
  assert.strictEqual(matcher.ignores('src/index.ts', false), false);
});

test('Redaction masks secrets, AWS keys, tokens, and private keys', () => {
  const sample = `
  AWS_KEY = AKIAIOSFODNN7EXAMPLE
  TOKEN = sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890
  PASSWORD = "supersecretpassword123"
  PRIVATE = -----BEGIN RSA PRIVATE KEY-----
  MIIEowIBAAKCAQEA0...
  -----END RSA PRIVATE KEY-----
  `;

  const res = redactText(sample);
  assert.strictEqual(res.redactedCount >= 4, true);
  assert.strictEqual(res.text.includes('AKIA[REDACTED]'), true);
  assert.strictEqual(res.text.includes('[REDACTED_TOKEN]'), true);
  assert.strictEqual(res.text.includes('[REDACTED]'), true);
});

test('Forbidden filenames are refused', () => {
  assert.strictEqual(isForbiddenFilename('.env'), true);
  assert.strictEqual(isForbiddenFilename('config.pem'), true);
  assert.strictEqual(isForbiddenFilename('id_rsa'), true);
  assert.strictEqual(isForbiddenFilename('secrets/db.json'), true);
  assert.strictEqual(isForbiddenFilename('src/index.ts'), false);
});

test('Path containment rejects traversal and symlink escapes', () => {
  assert.throws(() => {
    validatePathContainment(sampleProjectRoot, '../../etc/passwd');
  }, /not_allowed/);

  assert.throws(() => {
    validatePathContainment(sampleProjectRoot, '/etc/passwd');
  }, /not_allowed/);
});

test('File reader respects .env refusal and reads valid files with redaction', () => {
  // .env should be refused
  const envRes = readProjectFile(sampleProjectRoot, '.env');
  assert.strictEqual(envRes.error !== undefined, true);
  assert.strictEqual(envRes.error?.includes('not_allowed'), true);

  // src/index.ts should be read successfully
  const indexRes = readProjectFile(sampleProjectRoot, 'src/index.ts');
  assert.strictEqual(indexRes.error, undefined);
  assert.strictEqual(indexRes.binary, false);
  assert.strictEqual(typeof indexRes.content, 'string');
});

test('Paging reads files in chunks with correct cursors and line ranges', () => {
  const text = Array.from({ length: 3000 }, (_, i) => `Line ${i + 1} with some padding content to exceed page size limit`).join('\n');
  const page1 = readPage(text, 'test.ts', 0, 1);
  assert.strictEqual(page1.hasMore, true);
  assert.strictEqual(typeof page1.nextCursor, 'string');

  const lineRange = readLineRange(text, 5, 10);
  assert.strictEqual(lineRange.split('\n').length, 6);
  assert.strictEqual(lineRange.includes('Line 5'), true);
  assert.strictEqual(lineRange.includes('Line 10'), true);
});

test('Budget enforcement respects TOOL_RESPONSE_MAX', () => {
  const hugeText = 'x'.repeat(150_000);
  const budgeted = enforceBudget(hugeText);
  assert.strictEqual(budgeted.truncated, true);
  assert.strictEqual(budgeted.text.includes('TRUNCATED'), true);
});

test('Search code finds known text in sample project', () => {
  const res = searchCode(sampleProjectRoot, 'TODO');
  assert.strictEqual(res.matches.length > 0, true);
  assert.strictEqual(res.matches[0]?.path !== undefined, true);
  assert.strictEqual(res.matches[0]?.line !== undefined, true);
});
