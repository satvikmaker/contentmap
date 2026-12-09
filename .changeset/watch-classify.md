---
'contentmap': minor
---

`builder.watch()`'s handle has a `classify(path)` method. It returns `'config'`, `'content'` or `undefined`: what an event on that path would do under `contentmap dev`. It applies the same rule as the watcher itself, including the files an `afterBuild` hook wrote, which only the builder knows. It is for a host that takes file events itself, as the Astro loader does with Astro's watcher.
