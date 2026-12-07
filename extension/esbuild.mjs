// Bundles the extension and the local @codebridge/shared package into ONE file.
// Why: the installed extension has no node_modules, so everything it needs must be inside
// dist/extension.js. This also stops `vsce` from following workspace links into the parent folder.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',          // VS Code 1.85 ships Node 18
  external: ['vscode'],      // provided by VS Code at runtime
  sourcemap: false,
  logLevel: 'info',
});
