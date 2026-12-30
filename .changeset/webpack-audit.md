---
'@contentmap/webpack': patch
---

- A development and a production config in one `--watch` no longer share a content build. The production bundle could contain drafts.
- A one-off build started beside a dev server fails on invalid content, as it does alone.
- Closing one compiler no longer stops content from updating for the others.
- Every `compiler.run()` builds the content again.
- A changed `output.dir` while watching prints that webpack has to be started again.
