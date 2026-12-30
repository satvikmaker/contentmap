<div align="center">

<img src="website/public/logo.svg" alt="" width="72" height="72">

# contentmap

**Your Markdown, as typed TypeScript modules.**

[![npm](https://img.shields.io/npm/v/contentmap?color=black&label=npm)](https://www.npmjs.com/package/contentmap)
[![CI](https://img.shields.io/github/actions/workflow/status/satvikmaker/contentmap/ci.yml?branch=main&label=CI)](https://github.com/satvikmaker/contentmap/actions)
[![install size](https://img.shields.io/badge/install-8.6%20MB-black)](#how-it-compares)
[![license](https://img.shields.io/npm/l/contentmap?color=black)](LICENSE)

[Documentation](https://satvikmaker.github.io/contentmap/) · [Quick start](https://satvikmaker.github.io/contentmap/docs/start/quick-start/) · [Comparison](#how-it-compares) · [Releases](https://satvikmaker.github.io/contentmap/releases/) · [Roadmap](https://satvikmaker.github.io/contentmap/roadmap/)

</div>

---

contentmap is a **type-safe content layer** for JavaScript and TypeScript. It reads Markdown, MDX, YAML, JSON, TOML and remote APIs, validates every document against a schema you write, and emits typed modules your app imports directly — on any framework, or none.

It is a drop-in successor to [Contentlayer](https://github.com/timlrx/contentlayer2), and an alternative to [Velite](https://velite.js.org) and [Content Collections](https://www.content-collections.dev). `npx @contentmap/migrate` converts a config from any of the three.

## Quick look

**You write a schema.** Anything implementing [Standard Schema](https://standardschema.dev) works — zod, valibot, arktype, effect.

```ts
// contentmap.config.ts
import { defineCollection, defineConfig } from 'contentmap'
import { markdown } from '@contentmap/markdown'
import { z } from 'zod'

const posts = defineCollection({
  directory: 'content/posts',
  include: '**/*.md',
  schema: z.object({
    title: z.string(),
    date: z.coerce.date(),
    draft: z.boolean().default(false),
    content: z.string()
  }),
  transform: async (doc, ctx) => ({
    ...doc,
    slug: ctx.meta.slug,
    html: await ctx.markdown(),
    readingTime: await ctx.readingTime()
  })
})

export default defineConfig({ renderer: markdown(), collections: { posts } })
```

Rendering is opt-in: `ctx.markdown()` uses the renderer you configure, here [`@contentmap/markdown`](packages/markdown).

**You get a typed query.** No `any`, and nothing to regenerate by hand: the framework integrations and `contentmap dev` rebuild as you edit.

```ts
import { posts } from 'contentmap/generated'

const recent = posts
  .select('title', 'slug') // narrows the type to exactly these fields
  .where(p => !p.draft)
  .sortBy('date', 'desc') // sort by a field you didn't select
  .limit(5)
  .all()

const full = await posts.load('hello-world') // loads ONE document's body
```

That last line is the design. Every document is its own module, so listing posts never loads their contents.

## Install

```sh
npm i contentmap zod
npx contentmap init
npx contentmap build
```

`init` detects your framework, writes a config and a sample document, registers the tsconfig path and updates `.gitignore`. On Bun, use `bun add` and `bunx --bun contentmap`; on Deno, `deno add npm:contentmap npm:zod` and `deno run -A npm:contentmap`. Both are tested in CI, see [Bun and Deno](https://satvikmaker.github.io/contentmap/docs/start/bun-and-deno/). The [quick start](https://satvikmaker.github.io/contentmap/docs/start/quick-start/) walks through the rest.

## Why contentmap

- **The bundle stays small.** One module per document plus a lazy index, so a page that lists titles never ships bodies. The client runtime is **795 bytes** gzipped, with no dependencies, no `eval` and no `Proxy`; it runs under a strict CSP and on React Native.
- **The build fails when it should.** A document that violates its schema fails the build by default, and an unreadable corpus can never produce a "successful" truncated build — a regression gate runs on every commit. Every integration fails exactly where `contentmap build` does.
- **The install stays small.** 8.6 MB and 10 packages including zod; the core and its dependencies are 2.7 MB.
- **It doesn't depend on your bundler.** `contentmap build` is the product. The five framework integrations run the same builder, and CI diffs their output against the CLI's, so a toolchain change can't strand your content the way webpack-only plugins did.

## How it compares

Measured on **9 December 2026** on a dedicated Linux server, in a container pinned by digest (`node:22.23.5-bookworm-slim`, 4 CPUs, 6 GB). Each tool's latest release did the same job over the same 1,000 Markdown documents: frontmatter, schema validation and typed output, body kept. Build times are medians of 7 rounds. Reproduce it with `pnpm bench:docker`. The [benchmarks page](https://satvikmaker.github.io/contentmap/docs/compare/benchmarks/) has the method, the machine and every earlier run.

|                                     | **contentmap** 1.2       | Content Collections 0.15 | Velite 0.4               | Contentlayer2 0.5                    |
| ----------------------------------- | ------------------------ | ------------------------ | ------------------------ | ------------------------------------ |
| Installed size                      | **8.6 MB**               | 55.5 MB                  | 46.7 MB                  | 123.9 MB                             |
| Packages installed                  | **10**                   | 38                       | 131                      | 287                                  |
| Cold build, 1,000 documents         | **287 ms**               | 345 ms                   | 360 ms                   | 2,709 ms                             |
| Shipped to render 10 of 5,000 posts | **0.9 MB** (139 KB gzip) | 8.5 MB (2.3 MB gzip)     | 8.2 MB (2.3 MB gzip)     | 16.9 MB (2.7 MB gzip)                |
| A document fails its schema         | **the build fails**      | the build fails          | the build exits 0        | the build exits 0                    |
| Output                              | a module per document    | one array per collection | one array per collection | one array per type, with HTML bodies |
| Validators                          | any Standard Schema      | any Standard Schema      | its own `s` (zod-based)  | its own field DSL                    |
| Activity, as of 9 Dec 2026          | released 9 Dec 2026      | released 2 Dec 2026      | last release June 2026   | last commit May 2025                 |

The original Contentlayer 0.3.4 was measured in the same run: 130.2 MB, 299 packages, a 2,761 ms cold build, and it exits 0 on an invalid document too.

Content Collections is the closest alternative and a good tool; contentmap's differences there are per-document output, the install, and the build-failure guarantees. The [comparison page](https://satvikmaker.github.io/contentmap/docs/compare/alternatives/) goes through each tool in detail, including where it is the better choice.

## Features

|                         |                                                                                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Any validator**       | zod, valibot, arktype, effect — all four tested for parity                                                                                                            |
| **Any source**          | Markdown, MDX, YAML, JSON, JSONC, TOML, raw text, HTTP APIs, or your own via `defineLoader` / `defineParser`                                                          |
| **Typed projections**   | `select()` narrows the row type; `where`, `sortBy` and `groupBy` still reach the whole index                                                                          |
| **MDX**                 | JSX in content, components imported in, values exported out — [`@contentmap/mdx`](packages/mdx)                                                                       |
| **Syntax highlighting** | VS Code grammars and themes at build time, light and dark — [`@contentmap/shiki`](packages/shiki)                                                                     |
| **Images**              | Dimensions read at build time so pages stop jumping, and 21-byte [thumbhash](https://evanw.github.io/thumbhash/) placeholders — [`@contentmap/image`](packages/image) |
| **Assets**              | Content-hashed copying, URL rewriting in rendered HTML, orphan cleanup                                                                                                |
| **References**          | Cross-collection lookups with cycle detection, resolved on demand                                                                                                     |
| **Remote content**      | ETag revalidation, `--frozen` for offline CI, credentials kept out of the cache                                                                                       |
| **Incremental**         | A transform cache keyed by content digest, never by mtime alone                                                                                                       |
| **Watch mode**          | Debounced, coalesced, one build at a time; a broken config keeps the last good output                                                                                 |
| **After the build**     | A hook with every document in hand — search indexes, feeds, tag counts — run identically by the CLI and every integration                                             |
| **Search**              | Pagefind, Orama or MiniSearch indexes from your collections — [`@contentmap/search`](packages/search)                                                                 |
| **Feeds**               | RSS, Atom, JSON Feed, `sitemap.xml` and `llms.txt` — [`@contentmap/feed`](packages/feed)                                                                              |
| **Dates from git**      | Created, updated and authors, through renames, and never a wrong date from a shallow clone — [`@contentmap/git`](packages/git)                                        |
| **Editor support**      | Completion, hover and checks inside Markdown frontmatter, from your schemas — [`@contentmap/language-server`](packages/language-server)                               |
| **Diagnostics**         | Grouped by kind, with code frames, did-you-mean hints, and `--json` for CI                                                                                            |

### Transform context

Inside `transform`, `ctx` gives you: `meta`, `sourcePath`, `body`, `markdown()`, `mdx()`, `plain()`, `excerpt()`, `toc()`, `readingTime()`, `image()`, `asset()`, `emitFile()`, `documents()`, `siblings()`, `reference()`, `addWatchFile()`, `cache()` and `skip()`.

`meta.filePath` is relative to the collection's directory; `sourcePath` is the absolute path of the file on disk, and `undefined` for documents a loader produced. The [transform guide](https://satvikmaker.github.io/contentmap/docs/guides/transforms/) covers every member.

### After the build

`afterBuild` runs once a build has succeeded, with every document in hand.

```ts
import { defineCollection, defineConfig } from 'contentmap'
import { z } from 'zod'

const posts = defineCollection({
  directory: 'content/posts',
  include: '**/*.md',
  schema: z.object({ title: z.string(), tags: z.array(z.string()).default([]) })
})

export default defineConfig({
  collections: { posts },
  afterBuild: async ctx => {
    const search = ctx.documents(posts).map(({ title, _meta }) => ({ title, path: _meta.path }))
    await ctx.writeFile('public/search.json', JSON.stringify(search))
  }
})
```

`contentmap build`, `contentmap dev` and every integration run it the same way. `ctx.writeFile` skips unchanged bytes, so a dev server doesn't reload for nothing. A hook that throws fails the build.

### CLI

```
contentmap build      Build once. Non-zero exit on error.
contentmap dev        Build and watch.
contentmap check      Validate only; emit nothing. For CI.
contentmap clean      Remove generated output, keeping the cache.
contentmap init       Scaffold config, sample content and tsconfig path.
```

Useful flags: `--frozen` (refuse the network), `--json` (machine-readable), `--verbose` (per-phase timings), `--cache-dir`, `--concurrency`, `--on-validation-error`. All of them are in the [CLI reference](https://satvikmaker.github.io/contentmap/docs/reference/cli/).

## Packages

All packages are versioned and released together. Everything beyond the core is opt-in, so you install only what you use.

| Package                                                   | What it's for                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [`contentmap`](packages/contentmap)                       | The builder, CLI, runtime, parsers and `http()` loader                                |
| [`@contentmap/vite`](packages/vite)                       | Vite, SvelteKit, SolidStart, Qwik, React Router, TanStack Start, Analog               |
| [`@contentmap/next`](packages/next)                       | Next.js, on Turbopack and webpack                                                     |
| [`@contentmap/nuxt`](packages/nuxt)                       | Nuxt                                                                                  |
| [`@contentmap/astro`](packages/astro)                     | A loader for Astro's content layer                                                    |
| [`@contentmap/webpack`](packages/webpack)                 | webpack and Rspack                                                                    |
| [`@contentmap/markdown`](packages/markdown)               | Markdown rendering with marked                                                        |
| [`@contentmap/unified`](packages/unified)                 | Markdown rendering with remark and rehype plugins                                     |
| [`@contentmap/mdx`](packages/mdx)                         | MDX compilation, compatible with mdx-bundler's runtime                                |
| [`@contentmap/shiki`](packages/shiki)                     | Build-time syntax highlighting                                                        |
| [`@contentmap/image`](packages/image)                     | Image dimensions and thumbhash placeholders                                           |
| [`@contentmap/git`](packages/git)                         | Created and updated dates, authors and history from git                               |
| [`@contentmap/search`](packages/search)                   | Pagefind, Orama and MiniSearch indexes                                                |
| [`@contentmap/feed`](packages/feed)                       | RSS, Atom, JSON Feed, `sitemap.xml` and `llms.txt`                                    |
| [`@contentmap/language-server`](packages/language-server) | Completion for frontmatter in your editor, with a [VS Code extension](editors/vscode) |
| [`@contentmap/migrate`](packages/migrate)                 | The codemod from Contentlayer, Velite and Content Collections                         |

## Frameworks

| Framework                                                                     | Package               | Proven by                               |
| ----------------------------------------------------------------------------- | --------------------- | --------------------------------------- |
| Vite · SvelteKit · SolidStart · Qwik · React Router · TanStack Start · Analog | `@contentmap/vite`    | a real `vite build` in CI               |
| Next.js — Turbopack **and** webpack                                           | `@contentmap/next`    | [`examples/next`](examples/next)        |
| Nuxt                                                                          | `@contentmap/nuxt`    | [`examples/nuxt`](examples/nuxt)        |
| Astro                                                                         | `@contentmap/astro`   | [`examples/astro`](examples/astro)      |
| webpack · Rspack                                                              | `@contentmap/webpack` | [`examples/webpack`](examples/webpack)  |
| Anything else                                                                 | —                     | `contentmap build` in your build script |

Each example application is built with its real toolchain on every commit.

## Migrating

```sh
npx @contentmap/migrate
```

It reads your Contentlayer, Velite or Content Collections config, writes a contentmap one beside it, and reports anything that needs a human with the exact replacement. **Your original config is never modified.** Documents keep the shape your pages already read — Contentlayer's `body.raw`, `body.code` and `body.html` included — so most pages port unchanged. The [migration guides](https://satvikmaker.github.io/contentmap/docs/migrate/) cover each tool.

## Stability

**contentmap follows semver.** Every exported symbol of every package is recorded under [`api/`](api), and CI fails on a signature change that wasn't deliberate. Anything being removed is deprecated first, with its replacement named. CI runs Linux, macOS and Windows on Node 22 and 24, and checks Bun and Deno on every change. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Roadmap

Shipped:

- [x] A typed pipeline with per-document output and typed projections
- [x] Markdown, MDX, YAML, JSON, JSONC, TOML, raw text and custom parsers
- [x] Syntax highlighting, images, assets and cross-collection references
- [x] Remote sources, watch mode and an incremental cache
- [x] Drafts that show in dev, stay out of every build, and return with `--drafts` for previews (1.5)
- [x] Five framework integrations, each proven against its real toolchain
- [x] A codemod for Contentlayer, Velite and Content Collections, and [migration guides](https://satvikmaker.github.io/contentmap/docs/migrate/) for ten tools
- [x] `afterBuild` for search indexes, feeds and tag counts
- [x] Search indexes for Pagefind, Orama and MiniSearch
- [x] A [documentation site](https://satvikmaker.github.io/contentmap/), with release notes for every version
- [x] A JSON Schema per collection, so your editor completes YAML and JSON data files (1.6)
- [x] Completion and checks inside Markdown frontmatter (2.0)
- [x] RSS, Atom, JSON Feed, sitemaps and `llms.txt` from your collections (2.0)
- [x] Created and updated dates and authors from git (2.0)

Next:

- [ ] Search and RAG embeddings computed at build time
- [ ] Responsive images, with AVIF and WebP variants
- [ ] Codemods for Fumadocs MDX, Nuxt Content and Astro

The [roadmap](https://satvikmaker.github.io/contentmap/roadmap/) has the rest. [Open an issue](https://github.com/satvikmaker/contentmap/issues) to move something up the list.

## Author

contentmap is built and maintained by **Satvik Jagannath** ([satvikmaker](https://github.com/satvikmaker) on GitHub). Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT © Satvik Jagannath and contentmap contributors
