---
'contentmap': patch
'@contentmap/astro': patch
'@contentmap/image': patch
'@contentmap/markdown': patch
'@contentmap/mdx': patch
'@contentmap/migrate': patch
'@contentmap/next': patch
'@contentmap/nuxt': patch
'@contentmap/search': patch
'@contentmap/shiki': patch
'@contentmap/unified': patch
'@contentmap/vite': patch
'@contentmap/webpack': patch
---

Packages no longer ship sourcemaps, which were most of what they published. `contentmap` goes from 634.6 KB to 253.2 KB unpacked and `@contentmap/migrate` from 288.8 KB to 105.1 KB. The declaration maps pointed at `src/`, which was never published, so they could not resolve. The JavaScript in `dist/` is unminified ESM, so a stack trace into it stays readable without a map.

Every package now names its author, Satvik Jagannath, in `package.json`, and the root `package.json` points at the right repository.
