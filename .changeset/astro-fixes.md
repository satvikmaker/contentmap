---
'@contentmap/astro': patch
---

Fixes for the Astro loader:

- `astro dev` picks up content changes. The loader never listened to Astro's watcher, and every `load()` reused the first build, so even a full re-sync stored the content the server started with. It now listens on Astro's watcher, as Astro's own `glob()` loader does. Adding, editing or removing a content file, editing `contentmap.config.ts`, or editing a file a transform named with `ctx.addWatchFile()`, rebuilds and updates the collection's store, and each sync in dev gets a fresh build. Changes under a dot directory or `node_modules` are ignored, as `contentmap dev` ignores them, so Astro's own `.astro/` writes do not rebuild even with a collection `directory` of `.`.
- `contentmap.config.ts` is looked up in Astro's project root (`config.root`) rather than the current directory, so `astro build --root site` finds it. Passing `root` or `config` still decides it.
- The README no longer claims the dev server reloads on content changes without saying how; it describes what the loader does.
- Warnings show. `astro build` and each rebuild in `astro dev` print the build's warnings, such as a misspelt frontmatter key, in the same format as `contentmap build`. They were printed only when there were errors. Collections that share a build report it once.
