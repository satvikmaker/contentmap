---
'@contentmap/migrate': patch
---

Fixes for configs the codemod migrated or reported wrongly:

- `--out` and `--report` with an absolute path now write to that path. They were joined onto `--root`, so the files landed in a nested directory or the write failed.
- A config written for the original `contentlayer` package (imports from `contentlayer/source-files`) is now reported as contentlayer. The CLI said "Found a contentlayer2 config" and titled the report "Migrating from contentlayer2".
