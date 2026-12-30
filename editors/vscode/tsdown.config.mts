import { defineConfig } from 'tsdown'

// An extension is installed without its dependencies, so both files hold
// everything they need. VS Code provides `vscode` itself.
const shared = {
  platform: 'node',
  // The Node inside VS Code 1.91, the oldest one supported.
  target: 'node20',
  dts: false,
  minify: true,
  // jsonc-parser's default build loads its other files with a `require` no
  // bundler can follow, and the server ended at once with "Cannot find module
  // './impl/format'". Its ES modules bundle.
  inputOptions: { resolve: { mainFields: ['module', 'main'] } },
  deps: { alwaysBundle: [/.*/], neverBundle: ['vscode'], onlyBundle: false }
} as const

export default defineConfig([
  {
    ...shared,
    entry: ['src/extension.ts'],
    // Editors built on VS Code are often behind it, and only a recent one
    // loads an extension that is an ES module.
    format: 'cjs',
    outExtensions: () => ({ js: '.js' }),
    clean: true
  },
  {
    ...shared,
    entry: ['src/server.ts'],
    format: 'esm',
    outExtensions: () => ({ js: '.mjs' }),
    clean: false
  }
])
