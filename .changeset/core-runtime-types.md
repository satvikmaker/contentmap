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
- `_meta` lists only what is emitted. On an index row, and as a `groupBy('_meta')` key, it is `{ id, path, slug, filePath }`. On a loaded document it is everything except `digest`.
- A collection built with `format: 'bundle'` (set in `output`, on the collection, or with `--format`) has whole documents in its index, and its rows are now typed that way: `PostIndex` is `Post`, with every field and the document's `_meta`, whatever `index` and `heavy` say. The `index`, `heavy` and `_meta` points above apply to `modules`, the default, and to `both`, which writes the same output as `modules`.
- `AnyDocument` and `DocumentOf<C>`, what `afterBuild`'s `documents()` and a transform's `ctx.documents()`, `ctx.resolve()` and `ctx.resolveMany()` return, no longer declare `_meta.digest`. Those documents never carried it, and neither does a related document embedded in another.

**Code that compiled before may stop compiling.** The old types promised fields that were not there, so this code read `undefined` at runtime:

- Reading a field from an index row, or filtering or sorting on it, when the collection's `index` list leaves it out or its `heavy` list names it. `load(id)` returns the whole document.
- Reading `fileName`, `directory`, `extension` or `digest` from an index row's `_meta`, or `digest` from a loaded document's `_meta`. Use `load(id)`, or derive the first three from `_meta.filePath`.
- Reading `_meta.digest` from a document typed `AnyDocument` or `DocumentOf<C>`.

One of those did hold a value: a `sort` comparator and `ctx.siblings()` still receive `_meta.digest`, typed `AnyDocument`. It is a build-internal hash of the source file, and the type no longer offers it there either.

A `bundle` collection keeps everything its rows really carry. Only `digest` goes, which was never there. Two things change for one of those. A `PostIndex` built by hand, in a test or a story, now needs every field of the document. A helper whose parameter you typed `Query<Post, keyof PostIndex>` still accepts the collection, but that type describes a `modules` row, so reading `fileName`, `directory` or `extension` inside it stops compiling. Type the parameter `typeof posts` instead.

Annotations that spelled out the old `_meta` stop compiling even where they only read real values: `const m: DocumentMeta = post._meta`, or a row typed `Pick<Post, keyof PostIndex>`, whose `_meta` is a document's. Use the generated types instead: `PostIndex` for a row, `PostIndex['_meta']` for its `_meta`, `Post['_meta']` for a document's.
