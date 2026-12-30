# @contentmap/search

Search index hooks for [contentmap](https://github.com/satvikmaker/contentmap) — Pagefind, Orama or MiniSearch, built from your collections after every successful build.

```sh
npm i @contentmap/search minisearch
# or: npm i @contentmap/search pagefind
# or: npm i @contentmap/search @orama/orama @orama/plugin-data-persistence
```

```ts
import { defineCollection, defineConfig } from 'contentmap'
import { miniSearch } from '@contentmap/search'
import { z } from 'zod'

const posts = defineCollection({
  directory: 'content/posts',
  include: '**/*.md',
  schema: z.object({ title: z.string(), content: z.string() })
})

export default defineConfig({
  collections: { posts },
  afterBuild: miniSearch({
    collections: [posts],
    fields: ['title', 'content'], // searchable
    store: ['title', '_meta.path'], // carried into a hit
    out: 'public/search.json'
  })
})
```

## Indexed is not stored

`fields` and `store` are separate on purpose, and the difference is the whole point.

A field in `fields` is tokenised into an inverted index: the engine keeps terms, not prose, so the body is searchable and never travels. A field in `store` is copied into the payload verbatim, because a hit has to render as something.

Put `content` in `fields` and a query for a word in the body finds it. Put `content` in `store` and you have shipped the corpus — which is the thing contentmap exists to avoid, so it says so:

```
minisearch: storing content puts the full text of every document in the index.
Move it to `fields` to make it searchable without shipping it.
```

A warning rather than a refusal. A small corpus that genuinely wants its prose in the payload is a real choice; not knowing you made it is not.

## Engines

|              | ships                               | good for                                              |
| ------------ | ----------------------------------- | ----------------------------------------------------- |
| `miniSearch` | one JSON file, loaded whole         | a few hundred documents                               |
| `orama`      | one JSON file, loaded whole         | the same, with typed fields and facets                |
| `pagefind`   | a chunked bundle, fetched per query | thousands, where loading the index at all is the cost |

Each engine is an **optional peer**: install the one you use and nothing else arrives. Orama is two packages, `@orama/orama` and `@orama/plugin-data-persistence`, which writes and restores the file.

### `miniSearch`

Writes `{ options, index }` rather than the bare index. `MiniSearch.loadJSON` has to be handed the same options the index was built with, and drift between the two fails quietly rather than loudly — shipping them together is the only arrangement where a client cannot get it wrong.

```ts
const { options, index } = await fetch('/search.json').then(r => r.json())
const search = MiniSearch.loadJSON(JSON.stringify(index), options)
search.search('estuary')
```

`searchOptions` is MiniSearch's own `searchOptions`, the defaults for every `search()` on the client (`prefix`, `fuzzy`, `boost`, `combineWith`). Any other constructor option (`autoSuggestOptions`, `tokenize`, `processTerm`) goes in `options`:

```ts
miniSearch({
  collections: [posts],
  fields: ['title', 'content'],
  store: ['title'],
  out: 'public/search.json',
  searchOptions: { prefix: true, fuzzy: 0.2 },
  options: { autoSuggestOptions: { prefix: true } }
})
```

A `tokenize` or `processTerm` in `searchOptions` still builds the index too, as it did when `searchOptions` went to the constructor, and the hook warns you to move it to `options`.

MiniSearch splits text at spaces and punctuation, so in Chinese and Japanese a whole phrase is one word. Search those with `pagefind`, or give `options` a `tokenize` that splits them.

JSON cannot carry a function, so a `tokenize`, `processTerm` or `boostDocument` builds the index but does not ship with it, and the hook warns when it sees one. Pass the same function to `MiniSearch.loadJSON` on the client, or searches there tokenize differently from the index.

### `orama`

```ts
import { restore } from '@orama/plugin-data-persistence'
const db = await restore('json', await fetch('/search.json').then(r => r.text()))
```

Orama keeps every document it indexes, returns one with every hit, and keeps a sort copy of every string besides, so left to itself it would ship whatever it indexes. The hook gives it a documents store that keeps only `store` and the ids, and tells it not to sort by anything else, so a field that is only in `fields` is indexed as terms and goes no further. A field's Orama type is read from its values (string, number, boolean, or a list of one; a date becomes its ISO string, and values of more than one type are indexed as text); pass `schema: { field: 'enum' }` and so on for the rest. Content that is not in English needs `language: 'german'`, by Orama's name for it, or its words are split at every letter English does not have. Orama has no such language for Chinese, Japanese or Korean, and finds nothing in them. `id`, `collection` and a field that is only in `store` are there to filter and sort by, `where: { collection: 'posts' }`, and are not searched.

### `pagefind`

```ts
pagefind({
  collections: [docs],
  fields: ['title', 'content'],
  store: ['title'],
  filters: ['tags'],
  out: 'public/pagefind'
})
```

A hit links to `/<_meta.path>` unless you pass `url: (doc, collection) => string`. `_meta.path` is unique within a collection, not across collections, so pass `url` when you index more than one: Pagefind keeps one page per URL, and a document whose URL an earlier one already has is left out, with a warning that names it. `url` and `filters` are given the whole document, so a filter field does not have to be in `fields` or `store`, and `language` (default `'en'`) picks Pagefind's stemmer, and for `'zh'` and `'ja'` how it splits text into words.

Three things this does that a hand-written hook usually does not.

Pagefind's metadata is strictly flat strings, and frontmatter is full of dates and numbers. Hand it a `Date` and the service throws `invalid type: integer 3, expected a string`, failing the build with a message that names neither the document nor the field. Values are coerced first, dates to ISO.

The bundle is taken with `getFiles()` and written through `ctx.writeFile`, not left to Pagefind's own `writeFiles()`. Writing it directly skips the byte-compare, the atomic write, and the watcher exemption — so a dev build would notice a directory full of new files and rebuild on its own output.

Pagefind names its files by their content, so each build also deletes the index files an earlier one left in `out`. Otherwise the text of a page you deleted, edited or turned back into a draft would stay in your public directory. Files Pagefind did not make are left alone.

## Options

|               |                                                                  |
| ------------- | ---------------------------------------------------------------- |
| `collections` | Collections to index. Pass the definitions, not their names.     |
| `fields`      | Searchable fields. Dotted paths work: `_meta.path`.              |
| `store`       | Fields carried into a hit. Keep it small.                        |
| `out`         | A file for `miniSearch` and `orama`, a directory for `pagefind`. |
| `id`          | Identity of a document. Defaults to `<collection>/<_meta.id>`.   |
| `filter`      | Index only the documents it keeps — drafts, say.                 |

## Links

- [contentmap](https://github.com/satvikmaker/contentmap)
- [`afterBuild`](https://github.com/satvikmaker/contentmap#after-the-build)
