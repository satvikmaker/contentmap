# @contentmap/unified

A [remark](https://github.com/remarkjs/remark)/[rehype](https://github.com/rehypejs/rehype) renderer for [contentmap](https://github.com/satvikmaker/contentmap), for when you want the plugin ecosystem.

[@contentmap/markdown](https://github.com/satvikmaker/contentmap/tree/main/packages/markdown) is the lighter default. Reach for this one when you need remark or rehype plugins — footnotes, math, syntax highlighting, custom directives.

## Install

```sh
npm i @contentmap/unified
```

## Use

```ts
import { defineConfig, defineCollection } from 'contentmap'
import { unifiedRenderer } from '@contentmap/unified'
import rehypeHighlight from 'rehype-highlight'
import { z } from 'zod'

export default defineConfig({
  renderer: unifiedRenderer({ rehypePlugins: [rehypeHighlight] }),
  collections: {
    posts: defineCollection({
      directory: 'content/posts',
      include: '**/*.md',
      schema: z.object({ title: z.string() }),
      transform: async (doc, ctx) => ({ ...doc, html: await ctx.markdown() })
    })
  }
})
```

## Options

|                      |                                                                           |
| -------------------- | ------------------------------------------------------------------------- |
| `gfm`                | GitHub Flavored Markdown, through `remark-gfm`. Default `true`            |
| `headingIds`         | Give every heading an `id`, through `rehype-slug`. Default `true`         |
| `allowDangerousHtml` | Pass raw HTML through, see [below](#raw-html). Default `false`            |
| `remarkPlugins`      | remark plugins, each a plugin or `[plugin, options]`, after `remark-gfm`  |
| `rehypePlugins`      | rehype plugins, each a plugin or `[plugin, options]`, after `rehype-slug` |

The same options can be passed for one call, `ctx.markdown({ renderer: { headingIds: false } })`, which renders that call with them over the configured ones, as `ctx.mdx()` does. An option the call gives replaces the configured one, so plugins given per call replace the configured list. `ctx.toc()`, `ctx.plain()` and the other helpers keep using the configured render.

## Raw HTML

Raw HTML in markdown is **not** passed through by default, because doing so on untrusted content is an XSS vector. To allow it, install `rehype-raw` — an optional peer dependency — and set `allowDangerousHtml: true`:

```ts
unifiedRenderer({ allowDangerousHtml: true })
```

Only do this for content you control.

Leaving it off does not make untrusted content safe by itself: a markdown link may still point at `javascript:`. For content you do not control, add [`rehype-sanitize`](https://github.com/rehypejs/rehype-sanitize) to `rehypePlugins`, which drops such links. By default it also puts `user-content-` in front of every heading `id`.

## Links

- [contentmap documentation](https://github.com/satvikmaker/contentmap#readme)
- [Report an issue](https://github.com/satvikmaker/contentmap/issues)

MIT
