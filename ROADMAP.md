# contentmap roadmap

What is built, what is coming, and roughly in what order. The same roadmap is on the website at [satvikmaker.github.io/contentmap/roadmap](https://satvikmaker.github.io/contentmap/roadmap/), generated from [`website/content/roadmap.yaml`](website/content/roadmap.yaml); edit that file and both follow.

Dates are deliberately absent. Items move when they are ready, and the order reflects what unlocks the most for the most people rather than what is easiest.

**Want something moved up?** [Open an issue](https://github.com/satvikmaker/contentmap/issues). Real use cases reorder this list faster than anything else.

---

## Now

Being built for the next minor release.

- [ ] **`@contentmap/git`** — last-modified dates, authors and full history read from git, so "updated on" stops depending on frontmatter someone forgot to touch. Exposed as `ctx.git()`, cached by blob digest, and a shallow clone in CI is reported rather than silently producing wrong dates.
- [ ] **Feeds and sitemaps** — RSS, Atom, JSON Feed and `sitemap.xml` from collections you already declared, as ready-made `afterBuild` hooks in a `@contentmap/feed` package. Each format validated against its spec in CI.
- [ ] **llms.txt from your content** — `llms.txt` and `llms-full.txt` generated from your collections, respecting `select()` projections so you choose exactly which fields reach a model.

## Next

Committed, and starts once Now ships.

- [ ] **Build-time embeddings** — semantic search and RAG indexes computed at build time and cached by content digest, so an unchanged document is never re-embedded. Bring your own embedding function.
- [ ] **Typed references everywhere** — `ctx.documents()` and references narrowed to the referenced collection's exact type, with no annotations.
- [ ] **Explicit `.d.ts` emission** — structural declarations as an alternative to the trampoline, for projects whose tooling cannot resolve the config type.
- [ ] **Codemods for more tools** — `@contentmap/migrate` extended to Fumadocs MDX, Nuxt Content and Astro's content collections, whose configs declare collections and schemas the codemod can convert. Each converter with fixtures built in CI and a report of what needs a human.
- [ ] **Responsive images** — AVIF and WebP variants and `srcset` generation in `@contentmap/image`, optional and sharp-backed, so a project that only wants dimensions keeps today's footprint.
- [ ] **Stable ids and paths** — four behaviours that are wrong but that projects may rely on, changed together with upgrade notes: a data file holding a one-item array gives that document the file's own id, so adding a second item renames it from `authors` to `authors[0]`; `-c` resolves against the working directory while `-o` and `--cache-dir` resolve against the config's directory; `ctx.emitFile()` returns an absolute machine path that can end up in output; and heading ids drop marks that change a word in Japanese, Hindi and other scripts, and the underscore in `snake_case`.
- [ ] **Performance history for every release** — the pinned benchmark container already runs on a dedicated server and the website keeps every dated run; next is running it automatically for each release and failing on a regression.

## Later

Committed, not yet scheduled.

- [ ] **First-party CMS loaders** — Sanity, Contentful, Storyblok, Payload and Notion on top of the `http()` primitive: typed, cached and safe under `--frozen`.
- [ ] **Localised collections** — locale-aware collections with fallback chains and per-locale queries.
- [ ] **More frameworks proven in CI** — Remix, Eleventy, Docusaurus and Angular (Analog) added to the example applications built on every commit.
- [ ] **Monorepo support** — several configs in one repository, shared collections and project references, without builds stepping on each other.
- [ ] **Broken-link and reference checks** — `contentmap check` catches a link to a document that does not exist, or a reference to one that was renamed, before a reader does.

## Exploring

A real use case exists; not yet committed to. Weigh in on any of these in an issue.

- [ ] **Completion inside Markdown frontmatter** — what YAML and JSON data files have since 1.6. The JSON Schema for it is already written; VS Code's YAML extension does not look inside Markdown yet ([vscode-yaml#207](https://github.com/redhat-developer/vscode-yaml/issues/207)), so it needs that upstream or an extension of our own.
- [ ] **Static query extraction** — scan application code for `select()` calls and emit exactly the projected shape, skipping the index entirely.
- [ ] **An MCP server for your content** — `contentmap mcp` exposes your collections to AI agents as typed, queryable tools, through the same query API your app uses.
- [ ] **Live collections** — request-time loaders with in-band errors, for content that cannot be built ahead of time.
- [ ] **Editor integration** — go to definition from a reference to the document it names, and hover cards with a document's validated data.
- [ ] **A documented plugin API** — a stable surface for third-party renderers, loaders and parsers, recorded under `api/` like everything else.

---

## Shipped

### Core pipeline

- [x] Config discovery for `contentmap.config.{ts,mts,js,mjs}`, project root only — never walking into a parent monorepo's config
- [x] Native `import()` loading with a `jiti` fallback, cache-busted on content digest
- [x] Glob collection with a `stat` prefilter, sorted for reproducible builds
- [x] Bounded-concurrency reads — never an unbounded `Promise.all`, gated in CI under `ulimit -n 64`
- [x] Content-digest change detection, paired with size so a same-millisecond rewrite is still seen
- [x] Parsers for frontmatter (`.md`, `.mdx`, `.markdown`), YAML, JSON, JSONC, TOML and raw text
- [x] Custom parsers via `defineParser`, dispatched per file extension
- [x] Array-at-root yields N documents, with issue paths prefixed by index
- [x] Drafts: one `draft` option on a collection, included by every dev server, left out of every build, with `--drafts` for preview deployments

### Validation and types

- [x] [Standard Schema](https://standardschema.dev) — zod, valibot, arktype and effect, all four tested for parity
- [x] Build fails by default on a schema violation
- [x] Severity policy: `fail | warn | skip | ignore`
- [x] Unknown-field reporting with did-you-mean hints
- [x] A JSON Schema per collection, for completion and checking of YAML and JSON files in an editor
- [x] Unserializable values rejected at compile time
- [x] `InferDoc` / `InferIndex` / `InferSchema` helpers
- [x] `isolatedDeclarations` throughout

### Output and query

- [x] One module per document plus a lazy index — reading titles never loads bodies
- [x] `bundle` format for small collections
- [x] Structured encoder preserving `Date`, `Map`, `Set`, `BigInt`, `RegExp`, `URL`
- [x] Byte-compare before write, atomic write, orphan cleanup from a manifest
- [x] Typed projections: `select` narrows the row type
- [x] `where`, `sortBy`, `groupBy`, `limit`, `skip`, `first`, `count`, `ids` reaching the whole index
- [x] `load()` / `loadAll()` for full documents, the only methods that trigger a dynamic import
- [x] Client runtime under 1 KB minified and gzipped, zero dependencies, no `eval`, no `Proxy`

### Content features

- [x] Renderers as opt-in packages: `@contentmap/markdown` (marked) and `@contentmap/unified` (remark/rehype)
- [x] MDX via `@contentmap/mdx` — JSX, component imports and value exports, compiled to a function body
- [x] MDX in mdx-bundler compat mode, so pages rendering with `getMDXComponent` or `useMDXComponent` keep working after a migration
- [x] `mdx({ minify: true })` — velite minified its MDX and this did not, which measured 2.5× larger on a real 54-document site; esbuild is an optional peer, so only the projects that ask for it install one
- [x] Syntax highlighting via `@contentmap/shiki` — VS Code grammars, single or light/dark themes
- [x] `ctx.markdown()`, `plain()`, `excerpt()`, `toc()`, `readingTime()`
- [x] Images: build-time dimensions, thumbhash placeholders, `sharp` optional
- [x] Assets: content-hashed copying, URL rewriting in rendered HTML, path-escape containment
- [x] Cross-collection references with cycle detection, resolved on demand
- [x] `ctx.cache()`, `ctx.emitFile()`, `ctx.addWatchFile()`, `ctx.skip()`
- [x] Persistent transform cache keyed by content digest, relocatable with `--cache-dir`
- [x] `afterBuild` — a hook with every document in hand, for search indexes, feeds and tag counts; run identically by the CLI and every integration, skipped after a failed build, and never mistaken by the watcher for a change
- [x] `@contentmap/search` — Pagefind, Orama and MiniSearch indexes from your collections, with `fields` and `store` kept separate so a body can be searchable without being shipped

### Sources

- [x] Remote content via `http()` with digest-keyed revalidation
- [x] `--frozen` for offline and reproducible CI builds
- [x] Credentials screened out of the cache, and redacted in diagnostics
- [x] Custom sources via `defineLoader`

### Developer experience

- [x] `build`, `dev`, `check`, `clean`, `init`
- [x] Diagnostics grouped by kind with code frames and hints
- [x] `--json` for machine-readable CI output
- [x] `--verbose` per-phase timings
- [x] Watch mode: debounced, coalesced, single in-flight build; a broken config keeps the last good output
- [x] `contentmap init` — framework detection, config, sample content, tsconfig path, `.gitignore`

### Integrations

- [x] `@contentmap/vite` — Vite, SvelteKit, SolidStart, Qwik, React Router, TanStack Start, Analog
- [x] `@contentmap/next` — Turbopack **and** webpack
- [x] `@contentmap/nuxt`, `@contentmap/astro`, `@contentmap/webpack`
- [x] Every adapter proven against its real toolchain by an example application in CI
- [x] CLI/plugin output parity diffed in CI, `afterBuild` output included
- [x] Every adapter fails a production build on exactly what fails `contentmap build`, and reports it in dev

### Migration

- [x] `@contentmap/migrate` for contentlayer2, velite and content-collections
- [x] Contentlayer field DSL to Zod — nested types included — `computedFields` to a transform, `_raw` rewritten onto the context
- [x] Configs read the way people write them: spreads, shorthands and shared definitions followed
- [x] Imports, constants and helper functions the moved code uses, carried across
- [x] Contentlayer's document shape kept — `body.raw`, `body.code`, `body.html` — so pages keep rendering
- [x] Completion callbacks — contentlayer's and content-collections' `onSuccess`, velite's `complete` — become `afterBuild`
- [x] A report of everything needing a human, with the exact replacement for each; nothing dropped silently
- [x] Every pattern it handles has a fixture, migrated and built for real in CI

### Engineering

- [x] CI matrix: Linux, macOS, Windows on Node 22 and 24
- [x] Bun and Deno in CI: every package packed into a fresh project and run on each runtime, the example applications built on each, and the whole test suite on Deno
- [x] Gates for silent data loss, bundle size, install footprint, runtime budget, and user-project typechecking
- [x] Head-to-head benchmark against all three incumbents, dated and reproducible
- [x] A documentation gate that type-checks every config example in the README, the package READMEs, the release notes and the website

### Documentation

- [x] [Documentation site](https://satvikmaker.github.io/contentmap/) — guides, every package, every framework, the full API reference and migration guides, built with contentmap itself
- [x] A migration guide and an honest comparison page for each of the ten most-used content tools: Fumadocs MDX, next-mdx-remote, mdx-bundler, Nuxt Content, Content Collections, Keystatic, Velite, Contentlayer2, Contentlayer and Astro's content collections. Every comparison page says where the other tool is the better choice
- [x] Release notes written for upgraders, published as GitHub releases and as a feed on the site
- [x] This roadmap, published as a page on the site from [`website/content/roadmap.yaml`](website/content/roadmap.yaml)

---

## Proven on real projects

Three applications nobody here wrote have been migrated and built, one per incumbent, with the numbers published and every part that needed a human written down. Each one found bugs the test suite had passed over, and each is now a fixture.

| Project                                                                                | From                | Through            | Write-up                                                                                                                                              |
| -------------------------------------------------------------------------------------- | ------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| [tailwind-nextjs-starter-blog](https://github.com/timlrx/tailwind-nextjs-starter-blog) | Contentlayer2       | `@contentmap/next` | [Migrating from Contentlayer](https://satvikmaker.github.io/contentmap/docs/migrate/from-contentlayer/#a-real-migration-tailwind-nextjs-starter-blog) |
| [svgl](https://github.com/pheralb/svgl)                                                | Content Collections | `@contentmap/vite` | [Migrating from Content Collections](https://satvikmaker.github.io/contentmap/docs/migrate/from-content-collections/#a-real-migration-svgl)           |
| [neobrutalism-components](https://github.com/ekmas/neobrutalism-components)            | Velite              | `@contentmap/next` | [Migrating from Velite](https://satvikmaker.github.io/contentmap/docs/migrate/from-velite/#a-real-migration-neobrutalism-components)                  |

`scripts/real-world.mjs` reproduces the first from its pinned commit.

---

## Principles

The constraints that decide what gets built, and what gets refused.

|                                  |                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **The CLI is the product**       | Bundler plugins are a convenience and are diffed against the CLI in CI. Contentlayer stopped executing the day Turbopack arrived; that must never be possible here |
| **Small on purpose**             | Every dependency is argued for. No forks of other people's libraries, no FP framework, plain TypeScript that any TypeScript developer can maintain                 |
| **Silence is the enemy**         | A build that cannot read its content must never report success. Gated in CI, not merely intended                                                                   |
| **Measured, not asserted**       | Every published number is reproducible from a script in this repository. Benchmarks state their date and hardware                                                  |
| **Maintainable by someone else** | Documented internals, tests as executable specification, no exotic abstractions. Bus factor is what killed the last one                                            |
