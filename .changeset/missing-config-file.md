---
'contentmap': patch
---

A path given with `--config` (or the `config` option) that is not a file is reported as `No contentmap config at …`. It was an `ENOENT` with a piece of contentmap's own source code.
