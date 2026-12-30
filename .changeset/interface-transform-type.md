---
'contentmap': patch
---

A transform declared to return an `interface` gives the collection that type. The generated type was `never`, so nothing read from such a document compiled, and `ctx.resolve(posts, id)` fell back to a document of unknown fields. A `type` alias of the same shape worked.
