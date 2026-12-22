---
'contentmap': minor
'@contentmap/mdx': minor
---

MDX documents get what Markdown ones have.

- `ctx.plain()`, `ctx.excerpt()`, `ctx.toc()` and `ctx.readingTime()` read an `.mdx` document as compiled, after your plugins, instead of its source as Markdown. No import lines in excerpts, and the contents list has the ids `rehype-slug` gave. No `renderer` is needed.
- `mdx({ assets: true })` copies the images and files a document refers to and points the page at the copies, with an image's width and height.
- `mdx({ format: 'mdx' })` reads `.md` files as MDX, for content that keeps its components there.
- With `compat: 'mdx-bundler'`, editing a component that a page imports rebuilds the page.
- `minify` no longer escapes text outside ASCII, which made a Russian page 1.7 times its size.

For a compiler of your own, `MdxCompiler.compile()` is handed an `MdxHost` as its third argument, and `toHtml()` is a new optional method.
