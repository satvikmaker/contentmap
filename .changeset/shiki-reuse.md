---
'@contentmap/shiki': patch
---

`shiki()` reuses its highlighter when the config is loaded again. Under `contentmap dev` each edit of the config kept another set of grammars in memory.
