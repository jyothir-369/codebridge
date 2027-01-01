import { spawn, spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';

// Phase 1 uses the extension test tsconfig so the `vscode` module resolves to the
// test mock, matching the existing full test runner.
process.env.TSX_TSCONFIG_PATH = path.resolve('extension/test/tsconfig.json');

// The extension end-to-end test imports the compiled relay from relay/dist and the
// shared package resolves to shared/dist, so ensure both are built before running.
function buildPackage(workspace) {
  const result = spawnSync('npm', ['run', 'build', '-w', workspace], {
    stdio: 'inherit',
    shell: true,
  });
  if (result.status !== 0) {
    console.error(`Phase 1 test runner: failed to build ${workspace} (exit ${result.status})`);
    process.exit(result.status ?? 1);
  }
}

buildPackage('shared');
buildPackage('relay');

// Explicit, isolated list of Phase 1 security, identity, workspace-registry,
// authentication, and authorization-envelope tests. No Phase 2-7 suites.
const phase1TestFiles = [
  'relay/test/phase1-security-boundary.test.ts',
  'relay/test/phase1-auth-envelope.test.ts',
  'relay/test/phase1-workspace-registry.test.ts',
  'relay/test/phase1-mcp-binding.test.ts',
  'relay/test/phase1-mcp-binding-fail-closed.test.ts',
  'relay/test/phase1-cloudflare-binding-parity.test.ts',
  'relay/test/session.test.ts',
  'relay/test/cloudflare-session.test.ts',
  'relay/test/websocket.test.ts',
  'extension/test/phase1-identity-binding.test.ts',
  'extension/test/phase1-workspace-identity.test.ts',
  'extension/test/phase1-workspace-enforcement.test.ts',
  'extension/test/phase1-canonical-paths.test.ts',
  'extension/test/phase1-signing-key-contract.test.ts',
];

const missing = phase1TestFiles.filter((f) => !fs.existsSync(f));
if (missing.length > 0) {
  console.error('Phase 1 test runner: missing test files:');
  for (const m of missing) console.error(`  - ${m}`);
  process.exit(1);
}

console.log('CodeBridge Phase 1 test runner');
console.log(`Running ${phase1TestFiles.length} Phase 1 test files:`);
for (const f of phase1TestFiles) console.log(`  - ${f}`);

const startedAt = Date.now();

const child = spawn(
  process.execPath,
  ['--test', '--test-force-exit', '--import', 'tsx', ...phase1TestFiles],
  { stdio: 'inherit' }
);

child.on('exit', (code, signal) => {
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (signal) {
    console.error(`Phase 1 tests terminated by signal ${signal} after ${elapsed}s`);
    process.exit(1);
  }
  const exitCode = code ?? 1;
  if (exitCode === 0) {
    console.log(`Phase 1 test summary: PASS (${phase1TestFiles.length} files, ${elapsed}s)`);
  } else {
    console.error(`Phase 1 test summary: FAIL (exit code ${exitCode}, ${phase1TestFiles.length} files, ${elapsed}s)`);
  }
  process.exit(exitCode);
});
