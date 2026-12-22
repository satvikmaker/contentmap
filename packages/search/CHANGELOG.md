# @contentmap/search

## 1.6.0

### Minor Changes

- be02807: - `orama({ language: 'german' })` for content that is not in English, whose words Orama otherwise splits at every letter English does not have.
  - A field that no document has is a warning, in every engine.
  - Orama indexes dotted fields such as `_meta.path`, and no longer matches every document when a query is the collection's name. A search that asks for `properties: ['id']` is now refused by Orama: add `_meta.path` to `fields` instead.
  - Pagefind files that an earlier build left behind are deleted, so an edited or unpublished page is not still served.
  - MiniSearch indexes a date in UTC rather than in the build machine's time zone. Needs MiniSearch 7.2.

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

- 1c6b5b2: `astro build`, and any Vite build that bundles contentmap, no longer warns "The above dynamic import cannot be analyzed by Vite". The config loader imports your config by URL, and `@contentmap/search` imports the search engine you chose by name. Both are meant to be dynamic, and are now marked `/* @vite-ignore */`.
- Updated dependencies [1c6b5b2]
  - contentmap@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [77d3362]
  - contentmap@1.4.0

## 1.3.0

### Minor Changes

- f378299: Fixes across all three engines: Pagefind URLs and filters, an Orama index that shipped what it only meant to index, Orama's types, MiniSearch's `searchOptions`, and id collisions.

  Minor rather than patch: `miniSearch()` gains an `options` option, and the exported `Row` gains a `document` field.

  - **Pagefind `url` and `filters` get the whole document.** They were given the row projected to `fields` and `store`. So `` url: doc => `/blog/${doc._meta.path}` `` threw, and the README's `filters: ['tags']` wrote no filters unless `tags` was also indexed or stored.
    - **Behaviour change:** without `url`, a hit now links to `/<_meta.path>`, as documented. It linked to `/<collection>/<id>`.
  - **Pagefind says when two documents share a URL.** It keeps one page per URL and dropped the other without a word, while the hook reported both as indexed. The `/<_meta.path>` default makes that easy across collections (`posts/hello` and `docs/hello` are both `/hello`). The first one is now indexed, the rest are named in a warning that points at `url`, and the count says how many were indexed.
  - **Orama no longer ships the fields it only indexes.** Orama stores every document it is given and keeps a sort copy of every string, so `fields: ['title', 'content']` wrote every document's full body into the index twice, with no warning. The hook now gives Orama a documents store that keeps only `id`, `collection` and `store`, and marks the rest unsortable. The body is still searchable.
    - **Behaviour change:** an Orama hit carries only `id`, `collection` and the `store` fields. Add a field to `store` to get it back in hits.
  - **Orama types fields from their values.** Every field was declared `'string'`, so a date, number, boolean or tag list failed the build with a schema validation error. Types are now read from the values: string, number, boolean, or a list of one. A date is stored as its ISO string and a `null` is left out. `schema` still overrides.
  - **MiniSearch `searchOptions` are MiniSearch's `searchOptions`.** They were spread into the constructor options, where `{ prefix: true }` meant nothing. They now ship as the client's default search options. A new `options` takes the other constructor options (`autoSuggestOptions`, `tokenize`, `processTerm`). A `searchOptions` holding constructor-only keys, such as the nested `searchOptions: { searchOptions: ... }` workaround, is still read as before, with a warning to move them, and a `tokenize` or `processTerm` in it still builds the index, with the same warning.
  - **MiniSearch says which functions it cannot ship.** JSON drops functions, so a `processTerm` or `boostDocument` built the index but never reached the client. The hook now names each one and says to pass it to `loadJSON`.
  - **A document's own `id` or `collection` no longer replaces the index's.** Listed in `fields` or `store`, a frontmatter `id: 1` in two collections gave two records the same id, and MiniSearch refused the index. The hook's own values now win, with a warning that names the field.
  - The README's Orama install line names `@orama/plugin-data-persistence` too, which `orama()` needs.

### Patch Changes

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

### Minor Changes

- 276cd18: New package: `@contentmap/search` — Pagefind, Orama or MiniSearch built from your collections after every successful build.

  `fields` and `store` are separate options, and the difference is the point. A field in `fields` is tokenised into an inverted index, so the body is searchable and never travels; a field in `store` is copied into the payload so a hit can render. Storing a heavy field — `content`, `html`, `body` — warns, because that is the corpus, and the cost of shipping it does not show up until someone loads the page.

  Each engine is an optional peer, and each one gets the handling a hand-written hook usually misses. MiniSearch indexes are written as `{ options, index }`, because `loadJSON` must be handed the options the index was built with and drift between them fails quietly. Orama's projection is load-bearing, since it keeps whole documents and returns one per hit. Pagefind metadata is coerced to strings first — hand it a `Date` and the service throws `invalid type: integer 3, expected a string` and fails the build naming neither document nor field — and its bundle is written through `ctx.writeFile` rather than its own `writeFiles()`, so it keeps the byte-compare, the atomic write, and the watcher exemption that stops a dev build rebuilding on its own output.

  `collectionNameOf` is now exported from `contentmap`. The `afterBuild` context takes a `CollectionRef`, so any package built on it has to resolve one to a name the way the builder does — including a definition that never set a `name` of its own.

### Patch Changes

- Updated dependencies [276cd18]
  - contentmap@1.2.0
