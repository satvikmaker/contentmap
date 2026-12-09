---
'@contentmap/migrate': patch
---

Fixes for configs the codemod migrated or reported wrongly:

- `--out` and `--report` with an absolute path now write to that path. They were joined onto `--root`, so the files landed in a nested directory or the write failed.
- A config written for the original `contentlayer` package (imports from `contentlayer/source-files`) is now reported as contentlayer. The CLI said "Found a contentlayer2 config" and titled the report "Migrating from contentlayer2".
- contentlayer's `onMissingOrIncompatibleData: 'skip-ignore'` now becomes `onValidationError: 'ignore'`. It was reported as having no equivalent, so the migrated build failed on the documents it was asked to skip.
- The report no longer says `useMDXComponent(post.body.code)` keeps working. It comes from `next-contentlayer2`, which the same run tells you to uninstall; the note now says to use `getMDXComponent` from `mdx-bundler/client` or `run()` from `@mdx-js/mdx` instead.
- contentlayer data types (`contentType: 'data'`) with no computed fields now get contentlayer's `type` field. The report said every document carried it, but no transform was generated to add it.
