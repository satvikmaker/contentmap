---
'contentmap': patch
---

The cache of `ctx.cache()` is read once per collection. Up to 64 documents start together, and each of them read and parsed the whole file. With a cache of 26 MB, a build that found everything cached used 1 GB of memory, and uses less than 400 MB now.
