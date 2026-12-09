---
'@contentmap/vite': patch
---

Fixes for the Vite plugin:

- The README says what a content change does in dev: the generated modules are invalidated and the page does a full reload. It said the plugin "triggers HMR", which would mean client state survives the change, and it does not.
- Warnings show. `vite build` and each rebuild under the dev server print the build's warnings, such as a misspelt frontmatter key, through Vite's logger and in the same format as `contentmap build`. They were printed only when there were errors.
