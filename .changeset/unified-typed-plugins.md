---
'@contentmap/unified': patch
---

`remarkPlugins` and `rehypePlugins` accept typed plugins, including the README's own example.

`UnifiedPlugin` was unified's bare `Plugin`, whose default transformer is typed over the unist `Node`. A plugin typed for hast's `Root`, as `rehype-slug`, `rehype-raw` and most of the ecosystem are, is not assignable to that under `strictFunctionTypes`. So `rehypePlugins: [rehypeSlug]` from the README failed to type-check. The type is now `Plugin<any[], any, any>`, bare or in an `[plugin, ...options]` tuple, which matches unified's own `Pluggable`. A string such as `'rehype-slug'` is still rejected.
