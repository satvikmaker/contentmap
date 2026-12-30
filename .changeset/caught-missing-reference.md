---
'contentmap': patch
---

A transform that catches a failed `ctx.resolve()`, `ctx.resolveMany()` or `ctx.reference()` and shows a fallback now runs again when the document it asked for is added. In a dev session, the fallback stayed until the page itself was saved.
