---
'@contentmap/vite': patch
---

Edits to content now reach SSR in dev, whatever Vite itself is watching.

After a rebuild the plugin invalidated one module — the generated `index.js` — and told only the browser. contentmap writes one module per document, which `load()` and `loadAll()` import, so those stayed cached; and a module runner re-executes only on a reload sent down its own environment's channel, so SSR kept serving the previous content. It went unnoticed because Vite's own watcher usually cleared it as a side effect, which stopped the moment the generated directory was excluded from Vite's watcher ([#2](https://github.com/satvikmaker/contentmap/issues/2)).

Every module under the output directory is now invalidated in every environment's module graph and module runner, and each environment's channel is told once. Two related faults are fixed on the way. On Windows the output path used backslashes and Vite's ids never do, so not even the one module was matched. And the browser is told once per edit on every Vite from 5 to 8 — on Vite 6, `server.hot` is a separate object over the same websocket as the client environment's channel, and sending on both would have reloaded the page twice.
