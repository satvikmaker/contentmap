---
'@contentmap/vite': patch
---

Fixes for the Vite plugin:

- The README says what a content change does in dev: the generated modules are invalidated and the page does a full reload. It said the plugin "triggers HMR", which would mean client state survives the change, and it does not.
- Warnings show. `vite build` and each rebuild under the dev server print the build's warnings, such as a misspelt frontmatter key, through Vite's logger and in the same format as `contentmap build`. They were printed only when there were errors.
- With Vite's `root` set to a subdirectory such as `src`, the plugin still looks for `contentmap.config.ts` there and only there, but the error now says so and names the fix: `contentmap({ root: '.' })` when there is a config in the directory Vite was started from, otherwise the `root` and `config` plugin options. It said to pass `--config`, a CLI flag a Vite user cannot pass. The plugin does not fall back to the directory Vite was started from on its own, because that can be an unrelated project's, such as a monorepo root's when `vite --config apps/web/vite.config.ts` runs from the repository root.
