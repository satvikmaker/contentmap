---
'@contentmap/mdx': patch
---

- A heading written as JSX, `<h2>Usage</h2>`, has the id its entry in `ctx.toc()` links to.
- `mdx({ assets: true })` copies the images in a `srcSet`.
- `id={'setup'}`, `aria-hidden` and `aria-hidden={true}` are read like the plain attributes.
- An error in an MDX file names its line and column whatever caused it, not only for an unclosed tag.
