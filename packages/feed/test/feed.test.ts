import { describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { parseAtomFeed, parseJsonFeed, parseRssFeed } from 'feedsmith'
import { createBuilder } from '../../contentmap/src/builder.ts'
import { fixtureTest } from '../../contentmap/test/helpers.ts'
import { feed, llms, sitemap, type FeedItem, type FeedOptions } from '../src/index.ts'
import type { AfterBuildContext, AfterBuildHook } from 'contentmap'

/** Run a hook without a build, and return what it wrote and said. */
async function run(hook: AfterBuildHook) {
  const files: Record<string, string> = {}
  const warnings: string[] = []
  const info: string[] = []
  await hook({
    collections: [],
    root: '/',
    documents: () => [],
    writeFile: async (path: string, content: string | Uint8Array) => {
      files[path] = String(content)
      return path
    },
    logger: { info: m => info.push(m), warn: m => warnings.push(m), debug: () => {} }
  } as unknown as AfterBuildContext)
  return { files, warnings, info }
}

/** All three formats of one feed. */
async function render(items: readonly FeedItem[], options: Partial<FeedOptions> = {}) {
  const { files, warnings, info } = await run(
    feed({
      url: 'https://example.com',
      title: 'Example',
      author: { name: 'Ada' },
      items: () => items,
      rss: 'public/feed.xml',
      atom: 'public/atom.xml',
      json: 'public/feed.json',
      ...options
    })
  )
  const rss = files['public/feed.xml']!
  const atom = files['public/atom.xml']!
  const json = files['public/feed.json']!
  for (const text of [rss, atom ?? rss]) expect(XMLValidator.validate(text)).toBe(true)
  checkJsonFeed(JSON.parse(json))
  return { rss, atom, json, warnings, info }
}

/** What JSON Feed 1.1 requires, as its specification lists it. */
function checkJsonFeed(value: any): void {
  expect(value.version).toBe('https://jsonfeed.org/version/1.1')
  expect(typeof value.title).toBe('string')
  expect(Array.isArray(value.items)).toBe(true)
  for (const item of value.items) {
    expect(typeof item.id).toBe('string')
    expect(typeof (item.content_html ?? item.content_text)).toBe('string')
    for (const date of [item.date_published, item.date_modified]) {
      if (date !== undefined) {
        expect(date).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/)
      }
    }
    for (const author of item.authors ?? []) expect(Object.keys(author).length).toBeGreaterThan(0)
    for (const file of item.attachments ?? []) {
      expect([typeof file.url, typeof file.mime_type]).toEqual(['string', 'string'])
    }
  }
}

const post = (over: Partial<FeedItem> = {}): FeedItem => ({
  title: 'Hello',
  url: '/blog/hello',
  date: '2026-01-02',
  ...over
})

describe('feed()', () => {
  it('writes the same items in three formats that other parsers read', async () => {
    const { rss, atom, json, warnings } = await render(
      [
        post({
          updated: '2026-01-05T10:00:00+02:00',
          summary: 'A first post',
          content: '<p>Hi &amp; welcome</p>',
          tags: ['news', 'a & b'],
          image: '/hero.png',
          enclosure: { url: '/a.mp3', type: 'audio/mpeg', length: 1234 }
        })
      ],
      { description: 'All of it', language: 'en', copyright: '© Ada', icon: '/icon.png' }
    )
    expect(warnings).toEqual([])

    const r = parseRssFeed(rss)
    expect(r).toMatchObject({
      title: 'Example',
      link: 'https://example.com/',
      description: 'All of it',
      language: 'en',
      copyright: '© Ada',
      lastBuildDate: 'Mon, 05 Jan 2026 08:00:00 GMT',
      image: { url: 'https://example.com/icon.png' }
    })
    expect(r.items?.[0]).toMatchObject({
      title: 'Hello',
      link: 'https://example.com/blog/hello',
      guid: { value: 'https://example.com/blog/hello' },
      pubDate: 'Fri, 02 Jan 2026 00:00:00 GMT',
      description: 'A first post',
      categories: [{ name: 'news' }, { name: 'a & b' }],
      content: { encoded: '<p>Hi &amp; welcome</p>' },
      enclosures: [{ url: 'https://example.com/a.mp3', type: 'audio/mpeg', length: 1234 }]
    })
    expect(rss).toContain('<dc:creator>Ada</dc:creator>')
    expect(rss).toContain('<atom:link href="https://example.com/feed.xml" rel="self"')

    const a = parseAtomFeed(atom)
    expect(a).toMatchObject({
      id: 'https://example.com/atom.xml',
      title: { value: 'Example' },
      subtitle: { value: 'All of it' },
      updated: '2026-01-05T08:00:00Z',
      authors: [{ name: 'Ada' }]
    })
    expect(a.entries?.[0]).toMatchObject({
      id: 'https://example.com/blog/hello',
      title: { value: 'Hello' },
      published: '2026-01-02T00:00:00Z',
      updated: '2026-01-05T08:00:00Z',
      content: { value: '<p>Hi &amp; welcome</p>', type: 'html' },
      categories: [{ term: 'news' }, { term: 'a & b' }]
    })

    const j = parseJsonFeed(json)
    expect(j).toMatchObject({ feed_url: 'https://example.com/feed.json', language: 'en' })
    expect(j.items?.[0]).toMatchObject({
      url: 'https://example.com/blog/hello',
      content_html: '<p>Hi &amp; welcome</p>',
      date_published: '2026-01-02T00:00:00Z',
      image: 'https://example.com/hero.png',
      attachments: [{ mime_type: 'audio/mpeg', size_in_bytes: 1234 }]
    })
  })

  it('points links and images in the content at the site', async () => {
    // Relative to a feed reader they lead nowhere, though the page is fine.
    const { json } = await render([
      post({
        content:
          '<a href="/about">x</a> <a href=\'#part\'>x</a> <a href="mailto:a@b.c">x</a> <a href=next>x</a>' +
          '<img alt="href=/no" src="a.png" srcset="/a.png 1x, /b,c.png 2x">' +
          '<!-- <a href="/c"> --><pre>&lt;a href="/d"&gt;</pre><script>x = \'<a href="/e">\'</script>'
      })
    ])
    expect(JSON.parse(json).items[0].content_html).toBe(
      '<a href="https://example.com/about">x</a> <a href=\'https://example.com/blog/hello#part\'>x</a> <a href="mailto:a@b.c">x</a> <a href="https://example.com/blog/next">x</a>' +
        '<img alt="href=/no" src="https://example.com/blog/a.png" srcset="https://example.com/a.png 1x, https://example.com/b,c.png 2x">' +
        '<!-- <a href="/c"> --><pre>&lt;a href="/d"&gt;</pre><script>x = \'<a href="/e">\'</script>'
    )
  })

  it('keeps the parts of an SVG together', async () => {
    const content =
      '<svg><use href="#a"/><use xlink:href="#a"/><image xlink:href="/a.png"/><a href="#b">x</a></svg>'
    const { json } = await render([post({ content })])
    expect(JSON.parse(json).items[0].content_html).toBe(
      '<svg><use href="#a"/><use xlink:href="#a"/><image xlink:href="https://example.com/a.png"/><a href="https://example.com/blog/hello#b">x</a></svg>'
    )
  })

  it('makes the page of an author absolute', async () => {
    const { atom, json } = await render(
      [post(), post({ url: '/b', author: { name: 'Bob', url: 'people/bob' } })],
      { url: 'https://ada.github.io/blog', author: { name: 'Ada', url: '/about' } }
    )
    expect(atom.match(/<uri>.*(?=<)/g)).toEqual([
      '<uri>https://ada.github.io/about',
      '<uri>https://ada.github.io/blog/people/bob'
    ])
    const feed = JSON.parse(json)
    expect(feed.authors).toEqual([{ name: 'Ada', url: 'https://ada.github.io/about' }])
    expect(feed.items[1].authors[0].url).toBe('https://ada.github.io/blog/people/bob')
  })

  it('reads links whose characters are written as references', async () => {
    // As rehype-stringify, and so @contentmap/unified, writes `&` and `'`.
    const { json } = await render([
      post({
        content:
          '<img src="/_next/image?url=%2Fa.png&#x26;w=64" srcset="/i?a=1&#38;b=2 1x"><a href=\'/it&#x27;s\'>x</a>' +
          '<a href="&#47;a?x=1&amp;copy=2">x</a><a href="&#109;ailto:a@b.c">x</a>'
      })
    ])
    expect(JSON.parse(json).items[0].content_html).toBe(
      '<img src="https://example.com/_next/image?url=%2Fa.png&amp;w=64" srcset="https://example.com/i?a=1&amp;b=2 1x"><a href=\'https://example.com/it%27s\'>x</a>' +
        '<a href="https://example.com/a?x=1&amp;copy=2">x</a><a href="&#109;ailto:a@b.c">x</a>'
    )
  })

  it('stays well-formed whatever the text holds', async () => {
    const title = 'A < B & "C" ]]> \u0007\ud800 it’s 👩‍💻'
    const { rss, atom } = await render([post({ title, content: '<p>]]>\u0000</p>' })])
    const clean = 'A < B & "C" ]]>  it’s 👩‍💻'
    expect(parseRssFeed(rss).items?.[0]?.title).toBe(clean)
    expect(parseAtomFeed(atom).entries?.[0]?.title?.value).toBe(clean)
  })

  it('shows a tag in a plain summary as text', async () => {
    // Readers take an RSS description as HTML, so the tag would disappear.
    const { rss, atom } = await render([post({ summary: 'Use <details> & more' })])
    expect(rss).toContain('<description>Use &amp;lt;details&gt; &amp;amp; more</description>')
    expect(atom).toContain('<summary>Use &lt;details&gt; &amp; more</summary>')
  })

  it('writes the newest first, and as many as asked for', async () => {
    const { json, info } = await render(
      [
        post({ title: 'old', url: '/1', date: '2025-01-01' }),
        post({ title: 'new', url: '/2', date: new Date('2026-03-01') }),
        post({ title: 'same day, first', url: '/3', date: '2026-02-01' }),
        post({ title: 'same day, second', url: '/4', date: '2026-02-01' })
      ],
      { limit: 3 }
    )
    expect(JSON.parse(json).items.map((i: any) => i.title)).toEqual([
      'new',
      'same day, first',
      'same day, second'
    ])
    expect(info[0]).toContain('3 item(s), 1 older left out,')

    const old = await render(
      [
        post({ title: 'undated', url: '/1', date: undefined }),
        post({ title: 'undated too', url: '/2', date: undefined }),
        post({ title: 'a letter', url: '/3', date: '1965-04-01' })
      ],
      { atom: undefined }
    )
    expect(JSON.parse(old.json).items.map((i: any) => i.title)).toEqual([
      'a letter',
      'undated',
      'undated too'
    ])
  })

  it('is the same on a rebuild, and in any time zone', async () => {
    const items = [post({ date: '2026-01-02' })]
    const before = process.env['TZ']
    try {
      process.env['TZ'] = 'America/New_York'
      const first = await render(items)
      process.env['TZ'] = 'Asia/Tokyo'
      expect(await render(items)).toEqual(first)
    } finally {
      if (before === undefined) delete process.env['TZ']
      else process.env['TZ'] = before
    }
    // Read in the time zone of the build machine, so not a date at all here.
    const wrong = ['2026-01-02 09:00', 'Jan 2, 2026', new Date('nope'), '2026-13-01']
    // A typo, and March 2 to JavaScript.
    wrong.push('2026-02-30', '2026-02-29T10:00:00+02:00')
    for (const date of wrong) {
      await expect(render([post({ date })])).rejects.toThrow(/blog\/hello.*(date|valid)/)
    }
    await render([post({ date: '2028-02-29' })])
  })

  it('refuses what Atom does not allow, and writes nothing then', async () => {
    await expect(render([post({ date: undefined })])).rejects.toThrow(/no `date`/)
    await expect(render([post()], { author: undefined })).rejects.toThrow(/no author/)
    await expect(render([post({ id: 'posts/hello' })])).rejects.toThrow(/not a URI/)
    // RSS and JSON Feed take any of them.
    const loose = feed({
      url: 'https://example.com',
      title: 'x',
      items: () => [post({ id: 'posts/hello', date: undefined })],
      rss: 'public/feed.xml'
    })
    expect((await run(loose)).files['public/feed.xml']).toContain(
      '<guid isPermaLink="false">posts/hello</guid>'
    )
  })

  it('is valid with nothing in it', async () => {
    const { atom, rss } = await render([])
    expect(atom).toContain('<updated>1970-01-01T00:00:00Z</updated>')
    expect(rss).not.toContain('lastBuildDate')
  })

  it('warns when readers would drop an item', async () => {
    const { warnings } = await render([post(), post({ title: 'Other' })])
    expect(warnings).toEqual([expect.stringContaining('two items have the id https://example.com')])
  })

  it('warns when the content is Markdown', async () => {
    const { warnings } = await render([
      post({ content: '# Hello\n\nIt is **new**, a < b.' }),
      post({ url: '/b', content: 'Text' }),
      post({ url: '/c', content: '<p>Text</p>' }),
      post({ url: '/d', content: '' })
    ])
    expect(warnings).toEqual([
      expect.stringContaining(
        'content` of https://example.com/blog/hello and of 1 more has no HTML'
      )
    ])
  })

  it('keeps the path of a site that is not at the root', async () => {
    const { files } = await run(
      feed({
        url: 'https://ada.github.io/blog',
        title: 'x',
        items: () => [post({ url: 'posts/a' })],
        rss: 'public/feed.xml',
        json: { file: 'out/feed.json', url: 'news.json' }
      })
    )
    expect(files['public/feed.xml']).toContain('<link>https://ada.github.io/blog/posts/a</link>')
    expect(files['public/feed.xml']).toContain('href="https://ada.github.io/blog/feed.xml"')
    expect(files['out/feed.json']).toContain('"feed_url": "https://ada.github.io/blog/news.json"')
  })

  it.each([
    [{ url: 'example.com' }, /full address of the site/],
    [{ url: '/blog' }, /full address of the site/],
    [{ rss: undefined, atom: undefined, json: undefined }, /nothing to write/],
    [{ limit: 0 }, /`limit` must be/]
  ])('%o is refused when the config loads', async (options, message) => {
    await expect(render([], options as Partial<FeedOptions>)).rejects.toThrow(message)
  })
})

describe('sitemap()', () => {
  const parse = (text: string): any => {
    expect(XMLValidator.validate(text)).toBe(true)
    return new XMLParser({ ignoreAttributes: false, isArray: name => name === 'url' }).parse(text)
  }

  it('lists pages with what is known of them', async () => {
    const { files, warnings } = await run(
      sitemap({
        url: 'https://example.com',
        urls: () => [
          '/',
          { url: '/a?x=1&y=2', lastmod: '2026-01-02', images: ['/a.png'] },
          { url: '/блог', lastmod: new Date('2026-01-02T10:00:00Z'), alternates: { de: '/de' } }
        ]
      })
    )
    expect(warnings).toEqual([])
    const { urlset } = parse(files['public/sitemap.xml']!)
    expect(urlset['@_xmlns']).toBe('http://www.sitemaps.org/schemas/sitemap/0.9')
    expect(urlset.url).toEqual([
      { loc: 'https://example.com/' },
      {
        loc: 'https://example.com/a?x=1&y=2',
        lastmod: '2026-01-02',
        'image:image': { 'image:loc': 'https://example.com/a.png' }
      },
      {
        loc: 'https://example.com/%D0%B1%D0%BB%D0%BE%D0%B3',
        lastmod: '2026-01-02T10:00:00Z',
        'xhtml:link': {
          '@_rel': 'alternate',
          '@_hreflang': 'de',
          '@_href': 'https://example.com/de'
        }
      }
    ])
  })

  it('says so when a page is listed twice or is not on the site', async () => {
    const { files, warnings } = await run(
      sitemap({ url: 'https://example.com', urls: () => ['/a', '/a', 'https://other.com/'] })
    )
    expect(files['public/sitemap.xml']!.match(/<loc>/g)).toHaveLength(2)
    expect(warnings).toEqual([
      expect.stringContaining('/a is listed twice'),
      'sitemap: https://other.com/ is not below https://example.com/, so search engines ignore it here'
    ])
  })

  it('says so when a page of a site in a subpath is not below it', async () => {
    // `/` is the root of the host there, which belongs to somebody else.
    const urls = () => ['/', '/about', '', 'posts/a', 'https://ada.github.io/blog']
    const { warnings } = await run(sitemap({ url: 'https://ada.github.io/blog', urls }))
    expect(warnings).toEqual([
      'sitemap: https://ada.github.io/ and 1 more are not below https://ada.github.io/blog/, so search engines ignore them here'
    ])
  })

  it('splits past 50,000 pages, behind an index at the same address', async () => {
    const { files } = await run(
      sitemap({
        url: 'https://example.com',
        file: 'web/public/sitemap.xml',
        urls: () =>
          Array.from({ length: 50_001 }, (_, i) => ({ url: `/${i}`, lastmod: '2026-01-02' }))
      })
    )
    expect(Object.keys(files).sort()).toEqual([
      'web/public/sitemap-1.xml',
      'web/public/sitemap-2.xml',
      'web/public/sitemap.xml'
    ])
    expect(files['web/public/sitemap-1.xml']!.match(/<url>/g)).toHaveLength(50_000)
    expect(parse(files['web/public/sitemap.xml']!).sitemapindex.sitemap).toEqual([
      { loc: 'https://example.com/sitemap-1.xml', lastmod: '2026-01-02' },
      { loc: 'https://example.com/sitemap-2.xml', lastmod: '2026-01-02' }
    ])
  })
})

describe('llms()', () => {
  const options = {
    url: 'https://example.com',
    title: 'Example',
    summary: 'A site\nabout examples.',
    details: 'Everything is current.',
    sections: () => [
      {
        title: 'Docs',
        links: [
          {
            title: 'Arrays [new]',
            url: '/docs/a_(b)',
            description: 'How to\nuse them',
            content: '# Arrays [new]\n\nText.\n'
          },
          { title: 'Plain', url: '/docs/plain' }
        ]
      },
      { title: 'Empty', links: [] },
      { title: 'Optional', links: [{ title: 'More', url: '/more', content: '## Deep\n\nx' }] }
    ]
  }

  it('writes the format llmstxt.org describes', async () => {
    const { files } = await run(llms(options))
    expect(files).toEqual({
      'public/llms.txt': `# Example

> A site about examples.

Everything is current.

## Docs

- [Arrays \\[new\\]](https://example.com/docs/a_%28b%29): How to use them
- [Plain](https://example.com/docs/plain)

## Optional

- [More](https://example.com/more)
`
    })
  })

  it('writes the pages themselves when asked, each with its title once', async () => {
    const { files } = await run(llms({ ...options, full: 'public/llms-full.txt' }))
    expect(files['public/llms-full.txt']).toBe(`# Example

> A site about examples.

Everything is current.

# Arrays [new]

Source: https://example.com/docs/a_(b)

Text.

# More

Source: https://example.com/more

## Deep

x
`)
  })

  it('warns when `full` would hold no page', async () => {
    const sections = () => [{ title: 'Docs', links: [{ title: 'A', url: '/a' }] }]
    const { warnings } = await run(llms({ ...options, sections, full: 'public/llms-full.txt' }))
    expect(warnings).toEqual([expect.stringContaining('no page has a `content`')])
  })
})

it('a link that is missing is no link', async () => {
  // `ctx.documents('posts')` by name has no types to say so.
  const missing = undefined as unknown as string
  const url = 'https://example.com'
  await expect(run(sitemap({ url, urls: () => ['/', { url: missing }] }))).rejects.toThrow(
    'sitemap: number 2 of `urls`: undefined is not a URL'
  )
  const links = [{ title: 'A', url: missing }]
  await expect(
    run(llms({ url, title: 'x', sections: () => [{ title: 'Docs', links }] }))
  ).rejects.toThrow('llms: the url of "A": undefined is not a URL')
  const image = { src: '/a.png' } as unknown as string
  await expect(render([post({ image })])).rejects.toThrow(
    'image of https://example.com/blog/hello: {"src":"/a.png"} is not a URL'
  )
})

describe('in a build', () => {
  const CORE = pathToFileURL(resolve(import.meta.dirname, '../../contentmap/src/index.ts')).href
  const FEED = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

  fixtureTest('reads the documents, leaves drafts out, and rebuilds alike', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { feed, llms, sitemap } from ${JSON.stringify(FEED)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '*.md', draft: doc => doc.draft,
  schema: z.object({ title: z.string(), date: z.coerce.date(), draft: z.boolean().default(false), content: z.string() }),
  transform: (doc, ctx) => ({ ...doc, url: '/blog/' + ctx.meta.path })
})
const url = 'https://example.com'
export default defineConfig({ collections: { posts }, afterBuild: [
  feed({ url, title: 'Blog', items: ctx => ctx.documents(posts).map(p => ({ title: p.title, url: p.url, date: p.date })), rss: 'public/feed.xml' }),
  sitemap({ url, urls: ctx => ctx.documents(posts).map(p => ({ url: p.url, lastmod: p.date })) }),
  llms({ url, title: 'Blog', sections: ctx => [{ title: 'Posts', links: ctx.documents(posts) }], full: 'public/llms-full.txt' })
] })`
    )
    await fixture.write('content/a.md', '---\ntitle: A\ndate: 2026-01-02\n---\nHello')
    await fixture.write('content/b.md', '---\ntitle: B\ndate: 2026-01-03\ndraft: true\n---\nSecret')
    const files = ['feed.xml', 'sitemap.xml', 'llms.txt', 'llms-full.txt'].map(f => `public/${f}`)
    const build = async () => {
      expect((await createBuilder({ root: fixture.dir }).build()).diagnostics).toEqual([])
      return await Promise.all(files.map(file => fixture.read(file)))
    }
    const first = await build()
    for (const text of first) {
      expect(text).toContain('https://example.com/blog/a')
      expect(text).not.toMatch(/blog\/b|Secret/)
    }
    expect(first[3]).toContain('Hello')
    expect(await build()).toEqual(first)
  })

  fixtureTest('a mistake names itself in the build error', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { feed } from ${JSON.stringify(FEED)}
import { z } from 'zod'
const posts = defineCollection({ directory: 'content', include: '*.md', schema: z.object({ title: z.string() }) })
export default defineConfig({ collections: { posts }, afterBuild: feed({ url: 'https://example.com', title: 'Blog', atom: 'public/atom.xml',
  items: ctx => ctx.documents(posts).map(p => ({ title: p.title, url: p._meta.path })) }) })`
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\n')
    const { errors, diagnostics } = await createBuilder({ root: fixture.dir }).build()
    expect(errors).toBe(1)
    expect(diagnostics[0]?.message).toBe(
      'afterBuild failed: feed: https://example.com/a has no `date`, and Atom requires one on every item'
    )
  })
})
