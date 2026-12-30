---
'contentmap': patch
---

`contentmap build --json` and `check --json` print valid JSON when a config, a transform or a hook logs something. A `console.log` was printed to stdout before the report. It goes to stderr now.
