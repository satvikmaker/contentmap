---
'@contentmap/nuxt': patch
---

- Server routes, a feed or a sitemap for instance, show content edits in `nuxt dev`. They kept what they had at startup.
- `modules: [contentmapModule({ … })]` type-checks.
- Nuxt restarts when `output.dir` changes.
