---
'contentmap': patch
---

Fixes to the query runtime and to the generated types.

The query runtime is the code in `contentmap/runtime` that ships to the browser. It is now 795 bytes minified and gzipped, up from 684.

- `all()` returns a new array. Without a `select()`, it returned the collection's own array, so `posts.all().sort(...)` or `posts.all().pop()` changed every later query on the page.
- Dates compare by value. Before, `where({ date })` matched nothing, `groupBy('date')` gave every document its own group, and `sortBy('date', 'desc')` reversed the order of documents sharing a date.
- `load('constructor')`, `load('toString')` and other `Object.prototype` names reject with "no document with id". They resolved to `undefined` or threw a `TypeError`.

Generated types:

- A collection whose `name` differs from its key in `collections` now has types. Every type for it was `never`.
- The index type follows a collection's `index` or `heavy` list. That is `PostIndex`, and what `all()`, `first()`, `where()` and `groupBy()` return. Collections declared with `defineCollection` had both lists ignored and got the default index type. `index: []` now types as `_meta` only.
- `_meta` lists only what is emitted. On an index row it is `{ id, path, slug, filePath }`. On a loaded document it is everything except `digest`.

**Code that compiled before may stop compiling.** The old types promised fields that were not there, so this code read `undefined` at runtime:

- Reading a field from an index row, or filtering or sorting on it, when the collection's `index` list leaves it out or its `heavy` list names it. `load(id)` returns the whole document.
- Reading `fileName`, `directory`, `extension` or `digest` from an index row's `_meta`, or `digest` from a loaded document's `_meta`. Use `load(id)`, or derive the first three from `_meta.filePath`.

One case did work at runtime. With `format: 'bundle'`, index rows are whole documents and do carry `fileName`, `directory` and `extension`. The types now describe the index the same way for every format, so read those through `load(id)` or derive them from `_meta.filePath`.

If you annotated a row or a document with `DocumentMeta`, use the generated types instead: `PostIndex['_meta']` for a row, `Post['_meta']` for a document.
