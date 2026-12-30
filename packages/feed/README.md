# @contentmap/feed

RSS, Atom, JSON Feed, `sitemap.xml` and `llms.txt` for [contentmap](https://github.com/satvikmaker/contentmap), written from your collections after every successful build. No dependencies.

```sh
npm i @contentmap/feed
```

```ts
import { defineCollection, defineConfig } from 'contentmap'
import { feed, llms, sitemap } from '@contentmap/feed'
import { z } from 'zod'

const url = 'https://example.com'

const posts = defineCollection({
  directory: 'content/posts',
  include: '**/*.md',
  schema: z.object({
    title: z.string(),
    date: z.coerce.date(),
    summary: z.string(),
    content: z.string()
  }),
  transform: (post, ctx) => ({ ...post, url: `/blog/${ctx.meta.path}` })
})

export default defineConfig({
  collections: { posts },
  afterBuild: [
    feed({
      url,
      title: 'Example blog',
      author: { name: 'Ada Lovelace' },
      items: ctx =>
        ctx
          .documents(posts)
          .map(({ title, url, date, summary }) => ({ title, url, date, summary })),
      rss: 'public/feed.xml',
      atom: 'public/atom.xml',
      json: 'public/feed.json'
    }),
    sitemap({
      url,
      urls: ctx => ['/', ...ctx.documents(posts).map(p => ({ url: p.url, lastmod: p.date }))]
    }),
    llms({
      url,
      title: 'Example blog',
      sections: ctx => [{ title: 'Posts', links: ctx.documents(posts) }],
      full: 'public/llms-full.txt'
    })
  ]
})
```

Each hook takes one function that returns plain objects, so `map`, `filter` and several collections in one feed are ordinary code, typed by your config.

To put whole posts in the feed, give each item a `content` in HTML: what `ctx.markdown()` returned in the transform. The `content` field of a document is its Markdown, which is what `llms()` wants and a feed reader shows as it is.

## What it takes care of

- **Links in a post's HTML are made absolute.** `<img src="/a.png">` works on your page and is blank in a feed reader.
- **The files are the same on every machine.** Nothing comes from the clock or the time zone, so a build that changes no post changes no file. A date that machines read differently, such as `2026-01-02 09:00`, is an error.
- **The XML is always valid.** One stray control character in a title makes readers reject the whole feed, so those are removed and everything else is escaped.
- **Rules of the formats are checked.** Atom wants a date and an author, and readers show only one of two items with the same id. You hear about it in the build, with the page it concerns.
- **Large sitemaps are split** at 50,000 pages or 50 MB, behind an index at the same address.

Drafts are left out of a production build before the hooks run.

Every option: [the documentation](https://satvikmaker.github.io/contentmap/docs/packages/feed/). How to use it on a site: [the guide](https://satvikmaker.github.io/contentmap/docs/guides/feeds/).

## Licence

MIT
