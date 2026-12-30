---
'contentmap': major
---

`--outdir` and `--cache-dir` are relative to the directory the command runs in, as `--config` always was. Paths in the config are still relative to its root.

**Upgrading:** only a command that runs from another directory than the config's is affected, such as `contentmap build -c apps/web/contentmap.config.ts -o .contentmap`. Write `-o apps/web/.contentmap`.
