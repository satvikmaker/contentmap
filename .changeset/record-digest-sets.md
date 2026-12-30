---
'contentmap': patch
---

`http()` notices an edit inside a `Set` or `Map` that `data` returns. The record counted as unchanged, so the page kept its old values. A `BigInt` in `data` no longer fails the collection.
