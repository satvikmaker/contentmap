# @contentmap/unified

## 1.6.0

### Patch Changes

- be02807: - **image:** a photo with an EXIF rotation gets the width, height and placeholder a browser shows, instead of its sides swapped.
  - **markdown:** heading ids no longer depend on which page finished first when an extension is async, and an extension's own heading renderer is used.
  - **markdown, unified:** options changed between two `ctx.markdown({ renderer })` calls are noticed.
  - **shiki:** a fence's language matches in any case (` ```JSON `), and ` ```ansi ` is rendered.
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

### Minor Changes

- 0539fc1: `ctx.markdown({ renderer })` options reach the renderer.

  contentmap passes `renderer` to the renderer's `toHtml()` as its per-call options, and documents it that way, but `markdown()` and `unifiedRenderer()` read only the options they were configured with, so the option did nothing. Both now render that call with the given options over the configured ones, as `ctx.mdx(options)` does for MDX: `ctx.markdown({ renderer: { breaks: true } })` with `@contentmap/markdown`, `ctx.markdown({ renderer: { headingIds: false } })` with `@contentmap/unified`. An option the call gives replaces the configured one, so a list (`extensions`, `remarkPlugins`, `rehypePlugins`) given per call replaces the configured list. The same options object reused across documents builds its pipeline once. Anything other than an options object fails with a TypeError. `ctx.toc()`, `ctx.plain()` and the other helpers keep reading the configured render.

  The unified README now lists its options.

### Patch Changes

- ed3e42e: Packages no longer ship sourcemaps, which were most of what they published. `contentmap` goes from 634.6 KB to 253.2 KB unpacked and `@contentmap/migrate` from 288.8 KB to 105.1 KB. The declaration maps pointed at `src/`, which was never published, so they could not resolve. The JavaScript in `dist/` is unminified ESM, so a stack trace into it stays readable without a map.

  Every package now names its author, Satvik Jagannath, in `package.json`, and the root `package.json` points at the right repository.

- f378299: `remarkPlugins` and `rehypePlugins` accept typed plugins, including the README's own example.

  `UnifiedPlugin` was unified's bare `Plugin`, whose default transformer is typed over the unist `Node`. A plugin typed for hast's `Root`, as `rehype-slug`, `rehype-raw` and most of the ecosystem are, is not assignable to that under `strictFunctionTypes`. So `rehypePlugins: [rehypeSlug]` from the README failed to type-check. The type is now `Plugin<any[], any, any>`, bare or in an `[plugin, ...options]` tuple, which matches unified's own `Pluggable`. A string such as `'rehype-slug'` is still rejected.

- Updated dependencies [6a6d738]
- Updated dependencies [14b0ece]
- Updated dependencies [ed3e42e]
- Updated dependencies [d0f19a5]
- Updated dependencies [f0f51d2]
  - contentmap@1.3.0

## 1.2.1

### Patch Changes

- Updated dependencies [a65f7b6]
  - contentmap@1.2.1

## 1.2.0

### Patch Changes

- Updated dependencies [276cd18]
  - contentmap@1.2.0

## 1.1.0

### Patch Changes

- e287773: `remarkPlugins` and `rehypePlugins` now accept a configured plugin, `[plugin, options]`.

  That tuple is how every remark/rehype config in the ecosystem passes options, but it was handed to unified's `use()` whole — and `use()` reads a bare array as a _list_ of pluggables, so the options object was taken for a preset and rejected with `Expected usable value but received an empty preset`. Migrating [svgl](https://github.com/pheralb/svgl), which configures shiki that way, failed on every document. The option types were `readonly Plugin[]`, which could not express a configured plugin either; they are now `readonly UnifiedPlugin[]`, a type this package exports.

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
