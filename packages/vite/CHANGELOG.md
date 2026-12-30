# @contentmap/vite

## 2.0.0

### Patch Changes

- 8614659: Vite no longer watches the temporary files contentmap writes. On Deno they could end the dev server with `Cannot add property watcherUnusable, object is not extensible`, and on Node they were most of what Vite's watcher reported during a build.
- 2fcee2f: - `vite.config.ts` type-checks with the plugin on Vite 5, 6 and 7.
  - `vite preview` does not build the content again, so it starts where the sources are not deployed.
  - The dev server restarts when `output.dir` changes, and `vite build --watch` says that it has to be. Both kept serving the old directory.
  - The peer range ends at Vite 8. It promised Vite 9, which is not out.
- Updated dependencies [2c8b336]
- Updated dependencies [349ca5e]
- Updated dependencies [282db1f]
- Updated dependencies [130373c]
- Updated dependencies [3453bbf]
- Updated dependencies [c19624d]
- Updated dependencies [babbe59]
- Updated dependencies [1446afb]
- Updated dependencies [b6aa445]
- Updated dependencies [ddbfd2b]
- Updated dependencies [5cc9a8c]
- Updated dependencies [bbb7357]
- Updated dependencies [4cc04a6]
- Updated dependencies [03c55c1]
- Updated dependencies [a8ff1c7]
- Updated dependencies [66acb0b]
- Updated dependencies [2298c78]
- Updated dependencies [a1849f3]
- Updated dependencies [a031693]
- Updated dependencies [ff58189]
- Updated dependencies [ac1349c]
- Updated dependencies [29a30a4]
- Updated dependencies [aa106e9]
- Updated dependencies [eb80424]
- Updated dependencies [f02b32a]
- Updated dependencies [7aa6134]
- Updated dependencies [d238974]
- Updated dependencies [5bd161f]
- Updated dependencies [2c8b336]
- Updated dependencies [95b57ef]
- Updated dependencies [265ca3e]
- Updated dependencies [6733d19]
- Updated dependencies [5195b2a]
- Updated dependencies [7cde878]
- Updated dependencies [c4150de]
- Updated dependencies [a10c1c4]
- Updated dependencies [ba02990]
- Updated dependencies [0679347]
- Updated dependencies [eb80424]
- Updated dependencies [08f5f7d]
- Updated dependencies [a46af90]
- Updated dependencies [2187c1e]
- Updated dependencies [810be07]
  - contentmap@2.0.0

## 1.6.0

### Minor Changes

- be02807: - `vite build --watch` rebuilds content when it changes. Only the first bundle did.
  - The first Ctrl-C stops the dev server, and content keeps rebuilding after Vite restarts it for an edit to `vite.config` or `.env`. Changed plugin options apply after such a restart.
  - One `vite build` of a SvelteKit 3 site builds content once instead of three times.

### Patch Changes

- Updated dependencies [be02807]
- Updated dependencies [be02807]
- Updated dependencies [be02807]
- Updated dependencies [be02807]
  - contentmap@1.6.0

## 1.5.0

### Patch Changes

- Updated dependencies [c05751f]
- Updated dependencies [a47177b]
  - contentmap@1.5.0

## 1.4.2

### Patch Changes

- Updated dependencies
  - contentmap@1.4.2

## 1.4.1

### Patch Changes

- Updated dependencies [1c6b5b2]
  - contentmap@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [77d3362]
  - contentmap@1.4.0

## 1.3.0

### Patch Changes

- ea45888: Every integration now reports the builder's warnings, where it already reports errors. They were dropped.

  The builder warns when it carries on in a degraded state, and the CLI has always printed those warnings. The integrations read only the build result, so in a framework dev server or build they went nowhere:

  - **A config edit that failed to load.** Saving `contentmap.config.ts` with a syntax error or an import that does not resolve kept the previous config, as intended, but said nothing, so the edit appeared to do nothing at all.
  - **A rebuild that threw.** It failed in silence and the dev server kept serving the old content.
  - **A remote collection that could not be fetched.** `http()` with `onError: 'cache'` serves the last successful fetch, and with `onError: 'empty'` serves nothing. Both warn, because a build that quietly ships stale content is how a bad deploy goes unnoticed. Through `next build`, `vite build`, `nuxt build`, webpack or Astro, nothing was printed.

  The Vite plugin and the Astro loader report through the host's logger; Next, Nuxt and webpack write to stderr, as they do for diagnostics. Warnings are reported whatever `logging` is set to, since that option quiets the per-rebuild summary rather than problems.

- ed3e42e: Packages no longer ship sourcemaps, which were most of what they published. `contentmap` goes from 634.6 KB to 253.2 KB unpacked and `@contentmap/migrate` from 288.8 KB to 105.1 KB. The declaration maps pointed at `src/`, which was never published, so they could not resolve. The JavaScript in `dist/` is unminified ESM, so a stack trace into it stays readable without a map.

  Every package now names its author, Satvik Jagannath, in `package.json`, and the root `package.json` points at the right repository.

- e93ac77: Fixes for the Vite plugin:

  - The README says what a content change does in dev: the generated modules are invalidated and the page does a full reload. It said the plugin "triggers HMR", which would mean client state survives the change, and it does not.
  - Warnings show. `vite build` and each rebuild under the dev server print the build's warnings, such as a misspelt frontmatter key, through Vite's logger and in the same format as `contentmap build`. They were printed only when there were errors.
  - With Vite's `root` set to a subdirectory such as `src`, the plugin still looks for `contentmap.config.ts` there and only there, but the error now says so and names the fix: `contentmap({ root: '.' })` when there is a config in the directory Vite was started from, otherwise the `root` and `config` plugin options. It said to pass `--config`, a CLI flag a Vite user cannot pass. The plugin does not fall back to the directory Vite was started from on its own, because that can be an unrelated project's, such as a monorepo root's when `vite --config apps/web/vite.config.ts` runs from the repository root.

- Updated dependencies [6a6d738]
- Updated dependencies [14b0ece]
- Updated dependencies [ed3e42e]
- Updated dependencies [d0f19a5]
- Updated dependencies [f0f51d2]
  - contentmap@1.3.0

## 1.2.1

### Patch Changes

- 1ca2fc0: Edits to content now reach SSR in dev, whatever Vite itself is watching.

  After a rebuild the plugin invalidated one module — the generated `index.js` — and told only the browser. contentmap writes one module per document, which `load()` and `loadAll()` import, so those stayed cached; and a module runner re-executes only on a reload sent down its own environment's channel, so SSR kept serving the previous content. It went unnoticed because Vite's own watcher usually cleared it as a side effect, which stopped the moment the generated directory was excluded from Vite's watcher ([#2](https://github.com/satvikmaker/contentmap/issues/2)).

  Every module under the output directory is now invalidated in every environment's module graph and module runner, and each environment's channel is told once. Two related faults are fixed on the way. On Windows the output path used backslashes and Vite's ids never do, so not even the one module was matched. And the browser is told once per edit on every Vite from 5 to 8 — on Vite 6, `server.hot` is a separate object over the same websocket as the client environment's channel, and sending on both would have reloaded the page twice.

- Updated dependencies [a65f7b6]
  - contentmap@1.2.1

## 1.2.0

### Patch Changes

- Updated dependencies [276cd18]
  - contentmap@1.2.0

## 1.1.0

### Minor Changes

- c6f2d9a: A production build through any integration now fails on exactly what makes `contentmap build` exit 1, with the same report. Until now `vite build`, `next build`, `nuxt build` and a production webpack compile ignored content errors entirely, and Astro only warned — so a document that failed its schema vanished from the site while the build reported success. In development each integration prints the report and keeps serving, as `contentmap dev` does.

### Patch Changes

- Updated dependencies [07dce53]
- Updated dependencies [375b075]
- Updated dependencies [3e5a180]
- Updated dependencies [07dce53]
- Updated dependencies [abd668a]
  - contentmap@1.1.0

## 1.0.1

### Patch Changes

- Updated dependencies
  - contentmap@1.0.1

## 1.0.0

### Patch Changes

- Updated dependencies
  - contentmap@1.0.0

## 0.5.2

### Patch Changes

- Updated dependencies
  - contentmap@0.5.2

## 0.5.1

### Patch Changes

- Updated dependencies
  - contentmap@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies
  - contentmap@0.5.0

## 0.4.1

### Patch Changes

- Updated dependencies
  - contentmap@0.4.1

## 0.4.0

### Patch Changes

- Updated dependencies
  - contentmap@0.4.0

## 0.3.1

### Patch Changes

- Updated dependencies
  - contentmap@0.3.1

## 0.3.0

### Patch Changes

- Updated dependencies
  - contentmap@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies
  - contentmap@0.2.0

## 0.1.1

### Patch Changes

- Updated dependencies
  - contentmap@0.1.1

## 0.1.0

### Patch Changes

- Updated dependencies [feb9236]
  - contentmap@0.1.0
