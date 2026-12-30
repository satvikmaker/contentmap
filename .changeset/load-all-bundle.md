---
'contentmap': patch
---

`loadAll()` on a collection with `format: 'bundle'` takes time in proportion to the number of documents. It read through the whole index for each one: 40,000 documents took almost three seconds, and take about ten milliseconds now. `load()` in a loop gains the same.
