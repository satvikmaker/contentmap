---
'@contentmap/nuxt': patch
---

Fixes for the Nuxt module:

- `nuxt build` no longer starts a content watcher. The module checked only the `watch` option, which defaults to true, so a production build watched the content for as long as the process lived. It now watches only under `nuxt dev`.
- Warnings show. `nuxt build` and each rebuild under `nuxt dev` print the build's warnings, such as a misspelt frontmatter key, in the same format as `contentmap build`. They were printed only when there were errors.
