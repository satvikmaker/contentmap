// An RSS feed of every release, for readers who would rather be told.
import rss from '@astrojs/rss'
import type { APIContext } from 'astro'
import { releases } from 'contentmap/generated'

export async function GET(context: APIContext) {
  const items = await releases
    .where(r => !r.draft)
    .sortBy('order', 'desc')
    .loadAll()
  return rss({
    title: 'contentmap releases',
    description: 'Every contentmap release, with notes written for the people upgrading.',
    site: new URL(import.meta.env.BASE_URL, context.site ?? 'https://satvikmaker.github.io'),
    items: items.map(r => ({
      title: `contentmap ${r.version} — ${r.name}`,
      link: `${import.meta.env.BASE_URL.replace(/\/$/, '')}/releases/#v${r.version}`,
      pubDate: r.date,
      description: r.summary,
      content: r.html,
      categories: [r.kind]
    })),
    customData: '<language>en-gb</language>'
  })
}
