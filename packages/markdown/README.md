# @contentmap/markdown

The default markdown renderer for [contentmap](https://github.com/satvikmaker/contentmap), built on [marked](https://github.com/markedjs/marked).

Renderers are opt-in packages rather than core dependencies: a project rendering only JSON and YAML should not install a markdown parser, and a project that wants remark plugins should not carry marked as dead weight.

## Install

```sh
npm i @contentmap/markdown
```

## Use

Register it on the config, then call `ctx.markdown()` from a transform:

```ts
import { defineConfig, defineCollection } from 'contentmap'
import { markdown } from '@contentmap/markdown'
import { z } from 'zod'

export default defineConfig({
  renderer: markdown(),
  collections: {
    posts: defineCollection({
      directory: 'content/posts',
      include: '**/*.md',
      schema: z.object({ title: z.string() }),
      transform: async (doc, ctx) => ({
        ...doc,
        html: await ctx.markdown()
      })
    })
  }
})
```

`ctx.markdown()` renders the document body, with frontmatter stripped. It takes no string: it renders this document and nothing else. Relative images, and files the body links to, are copied into the output and rewritten to their public URLs (a link to another document is left alone); `ctx.markdown({ assets: false })` leaves them as written.

## Options

`markdown(options)` takes these four, and nothing else reaches marked:

|              |                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------ |
| `gfm`        | GitHub Flavored Markdown: tables, strikethrough, autolinks. Default `true`                       |
| `breaks`     | Turn a single newline into `<br>`. Default `false`, as in CommonMark                             |
| `headingIds` | Give every heading an `id`, the same one `ctx.toc()` reports. Default `true`                     |
| `extensions` | [marked extensions](https://marked.js.org/using_pro), applied in order, e.g. `@contentmap/shiki` |

Any other marked option is set through an extension, since a marked extension can carry options too. An extension that renders headings itself is used for them, and `headingIds` adds an `id` to any it leaves without one.

An `id` is made from the text a reader sees, with the `slugify` that `contentmap` exports, so a heading component or a link checker of your own can make the same one.

The same options can be passed for one call, `ctx.markdown({ renderer: { breaks: true } })`, which renders that call with them over the configured ones, as `ctx.mdx()` does. An option the call gives replaces the configured one, so `extensions` given per call replace the configured list. `ctx.toc()`, `ctx.plain()` and the other helpers keep using the configured render.

For remark and rehype plugins instead, use [@contentmap/unified](https://github.com/satvikmaker/contentmap/tree/main/packages/unified).

## Links

- [contentmap documentation](https://github.com/satvikmaker/contentmap#readme)
- [Report an issue](https://github.com/satvikmaker/contentmap/issues)

MIT
