---
'@contentmap/next': patch
'@contentmap/astro': patch
'@contentmap/webpack': patch
---

- **next:** a custom server (`node server.js`) in production serves the build without building content again, so it starts where the sources are not deployed. In development its first Ctrl-C stops it, and `next dev` as process 1 of a container builds content.
- **astro:** saves during a slow build make one more build instead of one each, and removing a collection from the config no longer stops the others from updating.
- **webpack:** `contentmap/generated` resolves when `resolve.alias` is a list.
