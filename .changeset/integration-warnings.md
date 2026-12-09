---
'@contentmap/vite': patch
'@contentmap/next': patch
'@contentmap/nuxt': patch
'@contentmap/webpack': patch
'@contentmap/astro': patch
---

Every integration now reports the builder's warnings, where it already reports errors. They were dropped.

The builder warns when it carries on in a degraded state, and the CLI has always printed those warnings. The integrations read only the build result, so in a framework dev server or build they went nowhere:

- **A config edit that failed to load.** Saving `contentmap.config.ts` with a syntax error or an import that does not resolve kept the previous config, as intended, but said nothing, so the edit appeared to do nothing at all.
- **A rebuild that threw.** It failed in silence and the dev server kept serving the old content.
- **A remote collection that could not be fetched.** `http()` with `onError: 'cache'` serves the last successful fetch, and with `onError: 'empty'` serves nothing. Both warn, because a build that quietly ships stale content is how a bad deploy goes unnoticed. Through `next build`, `vite build`, `nuxt build`, webpack or Astro, nothing was printed.

The Vite plugin and the Astro loader report through the host's logger; Next, Nuxt and webpack write to stderr, as they do for diagnostics. Warnings are reported whatever `logging` is set to, since that option quiets the per-rebuild summary rather than problems.
