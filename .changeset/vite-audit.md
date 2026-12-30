---
'@contentmap/vite': patch
---

- `vite.config.ts` type-checks with the plugin on Vite 5, 6 and 7.
- `vite preview` does not build the content again, so it starts where the sources are not deployed.
- The dev server restarts when `output.dir` changes, and `vite build --watch` says that it has to be. Both kept serving the old directory.
- The peer range ends at Vite 8. It promised Vite 9, which is not out.
