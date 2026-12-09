---
'@contentmap/migrate': patch
---

Fixes for configs the codemod migrated or reported wrongly:

- `--out` and `--report` with an absolute path now write to that path. They were joined onto `--root`, so the files landed in a nested directory or the write failed.
- A config written for the original `contentlayer` package (imports from `contentlayer/source-files`) is now reported as contentlayer. The CLI said "Found a contentlayer2 config" and titled the report "Migrating from contentlayer2".
- contentlayer's `onMissingOrIncompatibleData: 'skip-ignore'` now becomes `onValidationError: 'ignore'`. It was reported as having no equivalent, so the migrated build failed on the documents it was asked to skip.
- The report no longer says `useMDXComponent(post.body.code)` keeps working. It comes from `next-contentlayer2`, which the same run tells you to uninstall; the note now says to use `getMDXComponent` from `mdx-bundler/client` or `run()` from `@mdx-js/mdx` instead.
- contentlayer data types (`contentType: 'data'`) with no computed fields now get contentlayer's `type` field. The report said every document carried it, but no transform was generated to add it.
- velite helpers inside a zod schema, such as `s.array(s.image())` or `s.object({ og: s.image() })`, now become their zod equivalents. They were renamed to `z.image()` and the like, which do not exist, so the migrated config threw on load, and the report said nothing.
- The same goes for velite helpers outside the collection: in a schema fragment declared once and used by name (`const timestamps = s.object({ published: s.isodate() })`), and in a schema the codemod carries over whole, such as an `s.union([…])`. Each is reported, and its package is added to the install list.
- A velite helper keeps the chain after it: `s.isodate().optional()` becomes `z.coerce.date().optional()`, not a required `z.coerce.date()`.
- velite's `s.raw()` is filled from the body by a generated transform (`raw: ctx.body`). It became a `raw: z.string()` field that nothing filled, so every document failed on it.
- velite's `s.unique()` stays a `z.string()` field instead of being dropped, and the report shows a check that works, using `ctx.siblings()`. The old hint, reading the collection with `ctx.documents()`, is a cycle the build aborts on.
- A contentlayer reference to its own type (`of: Post` inside Post) now gets a hint that builds: look the id up in `await ctx.siblings()`. The general hint, `ctx.documents()`, is a cycle for a collection's own documents.
- A content-collections schema written as a function, `schema: (z) => ({ … })`, now becomes the `z.object({ … })` it describes. It was copied unchanged, and contentmap cannot validate with a function, so the build failed while the report said nothing needed attention.
- content-collections transforms are rewritten where contentmap's context behaves differently. A `_meta` destructured off the document (`({ _meta, ...doc }) => …`) is taken from the context, where contentmap puts it. `documents()` calls are awaited, since they return a promise here, and the transform becomes async if it was not. `cache(input, fn)` hands `input` to `fn` in the code itself, `() => (fn)(input)`, since contentmap calls `fn` with no arguments. All three used to fail at runtime.
- The report describes contentmap's transform context accurately. It no longer says `cache()` has no equivalent, and it points `collection.documents()` at `siblings()`.
- A content-collections transform that needed two of those rewrites at once, such as `(doc, { documents }) => … doc._meta.path …`, is no longer garbled. The second rewrite used positions from before the first, which produced `(doc, { doc, metauments })`, and turned a method that was not async, `transform(doc, context) { … }`, into `function ction (doc, context)`. Either way the migrated config did not parse.
- Only the transform's own document has its `_meta` moved onto the context. `documents(authors).find(a => a._meta.path === doc.author)` reads another document's `_meta`, which contentmap's `documents()` still carry, but every `x._meta` was rewritten to the current document's, so the lookup silently matched nothing.
- A content-collections transform named in the collection but declared elsewhere (`transform: withAuthor`) is reported as carried over unchanged, with the calls to change by hand. The report said its calls had been rewritten, which they had not, so the first build failed with `.find is not a function`.
