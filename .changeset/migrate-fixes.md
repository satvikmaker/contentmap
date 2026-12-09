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
- A velite helper keeps the chain after it: `s.isodate().optional()` becomes `z.coerce.date().optional()`, not a required `z.coerce.date()`.
- velite's `s.raw()` is filled from the body by a generated transform (`raw: ctx.body`). It became a `raw: z.string()` field that nothing filled, so every document failed on it.
- velite's `s.unique()` stays a `z.string()` field instead of being dropped, and the report shows a check that works, using `ctx.siblings()`. The old hint, reading the collection with `ctx.documents()`, is a cycle the build aborts on.
- A contentlayer reference to its own type (`of: Post` inside Post) now gets a hint that builds: look the id up in `await ctx.siblings()`. The general hint, `ctx.documents()`, is a cycle for a collection's own documents.
- A content-collections schema written as a function, `schema: (z) => ({ … })`, now becomes the `z.object({ … })` it describes. It was copied unchanged, and contentmap cannot validate with a function, so the build failed while the report said nothing needed attention.
