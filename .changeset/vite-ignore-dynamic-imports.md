---
'contentmap': patch
'@contentmap/search': patch
---

`astro build`, and any Vite build that bundles contentmap, no longer warns "The above dynamic import cannot be analyzed by Vite". The config loader imports your config by URL, and `@contentmap/search` imports the search engine you chose by name. Both are meant to be dynamic, and are now marked `/* @vite-ignore */`.
