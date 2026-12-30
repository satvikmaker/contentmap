---
'contentmap': patch
---

`sortBy()` sorts correctly when a document has `NaN` or an invalid `Date` in the field. One such document left the others out of order. They now come last in either direction, as `null` and `undefined` do.
