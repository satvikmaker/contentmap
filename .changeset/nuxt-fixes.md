---
'@contentmap/nuxt': patch
---

Fixes for the Nuxt module:

- `nuxt build` no longer starts a content watcher. The module checked only the `watch` option, which defaults to true, so a production build watched the content for as long as the process lived. It now watches only under `nuxt dev`.
