---
'@contentmap/markdown': minor
'@contentmap/unified': minor
---

`ctx.markdown({ renderer })` options reach the renderer.

contentmap passes `renderer` to the renderer's `toHtml()` as its per-call options, and documents it that way, but `markdown()` and `unifiedRenderer()` read only the options they were configured with, so the option did nothing. Both now render that call with the given options over the configured ones, as `ctx.mdx(options)` does for MDX: `ctx.markdown({ renderer: { breaks: true } })` with `@contentmap/markdown`, `ctx.markdown({ renderer: { headingIds: false } })` with `@contentmap/unified`. An option the call gives replaces the configured one, so a list (`extensions`, `remarkPlugins`, `rehypePlugins`) given per call replaces the configured list. The same options object reused across documents builds its pipeline once. Anything other than an options object fails with a TypeError. `ctx.toc()`, `ctx.plain()` and the other helpers keep reading the configured render.

The unified README now lists its options.
