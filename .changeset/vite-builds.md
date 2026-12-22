---
'@contentmap/vite': minor
---

- `vite build --watch` rebuilds content when it changes. Only the first bundle did.
- The first Ctrl-C stops the dev server, and content keeps rebuilding after Vite restarts it for an edit to `vite.config` or `.env`. Changed plugin options apply after such a restart.
- One `vite build` of a SvelteKit 3 site builds content once instead of three times.
