# @contentmap/vite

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
