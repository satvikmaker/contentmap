---
'@contentmap/search': minor
---

Fixes across all three engines: Pagefind URLs and filters, an Orama index that shipped what it only meant to index, Orama's types, MiniSearch's `searchOptions`, and id collisions.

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
