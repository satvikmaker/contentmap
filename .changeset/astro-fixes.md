---
'@contentmap/astro': patch
---

Fixes for the Astro loader:

- `astro dev` picks up content changes. The loader never listened to Astro's watcher, and every `load()` reused the first build, so even a full re-sync stored the content the server started with. It now listens on Astro's watcher, as Astro's own `glob()` loader does. Adding, editing or removing a content file, editing `contentmap.config.ts`, or editing a file a transform named with `ctx.addWatchFile()`, rebuilds and updates the collection's store, and each sync in dev gets a fresh build. What counts as a change follows `contentmap dev`: the output never does, and a hidden folder or `node_modules` counts only where the collection's scan reads it (a collection directory under a dot folder such as `.content/posts`, or one an `include` names, such as `.drafts/*.md`). So Astro's own `.astro/` writes no longer set off extra rebuilds after each sync with a collection `directory` of `.`, and a file an `afterBuild` hook writes into a collection directory never starts a rebuild. The loader asks the builder's watch handle, which applies `contentmap dev`'s rule, instead of keeping a copy of it.
- `contentmap.config.ts` is looked up in Astro's project root (`config.root`) rather than the current directory, so `astro build --root site` finds it. Passing `root` or `config` still decides it.
- The README no longer claims the dev server reloads on content changes without saying how; it describes what the loader does.
- Warnings show. `astro build` and each rebuild in `astro dev` print the build's warnings, such as a misspelt frontmatter key, in the same format as `contentmap build`. They were printed only when there were errors. Collections that share a build report it once.
