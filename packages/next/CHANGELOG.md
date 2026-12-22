# @contentmap/next

## 1.6.0

### Patch Changes

- be02807: - **next:** a custom server (`node server.js`) in production serves the build without building content again, so it starts where the sources are not deployed. In development its first Ctrl-C stops it, and `next dev` as process 1 of a container builds content.
  - **astro:** saves during a slow build make one more build instead of one each, and removing a collection from the config no longer stops the others from updating.
  - **webpack:** `contentmap/generated` resolves when `resolve.alias` is a list.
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

- 9d3cd55: Fixes for `withContentmap`:

  - It accepts a config typed `NextConfig`, as create-next-app writes it. The parameter was `Record<string, unknown>`, which an interface is not assignable to, so `next build` failed its type check on `next.config.ts`. The return type now keeps the config's own type.
  - A config written as a function, `(phase, { defaultConfig }) => config`, is wrapped and called by Next as before. It was spread into an object, which copies nothing, so the whole config was silently dropped.
  - `contentmap.config.ts` is looked up next to the `next.config` that calls `withContentmap`, not in the current directory, so `next build apps/web` from a repository root builds that app's content. Passing `root` or `config` still decides it.
  - The content builds once per `next build`. Next evaluates `next.config` again in each worker it starts (child processes under webpack, a thread under Turbopack), and each one built the content again and ran `afterBuild` again: four times under webpack, twice under Turbopack.
  - Warnings show. `next build` and each rebuild under `next dev` print the build's warnings, such as a misspelt frontmatter key, in the same format as `contentmap build`. They were printed only when there were errors.
  - It works wherever it sits among other config plugins. `withMDX(withContentmap(config))` and `withBundleAnalyzer(...)` copy the config they are given, and the copy lost the `then` that makes Next wait for the first build. Next then compiled before the content existed, and a content build that failed no longer failed `next build`. The `then` is now an ordinary property, so it is copied along, and it resolves to the config Next is given, including what the other plugins added and without the `then` itself.

- ed3e42e: Packages no longer ship sourcemaps, which were most of what they published. `contentmap` goes from 634.6 KB to 253.2 KB unpacked and `@contentmap/migrate` from 288.8 KB to 105.1 KB. The declaration maps pointed at `src/`, which was never published, so they could not resolve. The JavaScript in `dist/` is unminified ESM, so a stack trace into it stays readable without a map.

  Every package now names its author, Satvik Jagannath, in `package.json`, and the root `package.json` points at the right repository.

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
