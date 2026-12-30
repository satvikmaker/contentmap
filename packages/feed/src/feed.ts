import type { AfterBuildContext, AfterBuildHook } from 'contentmap'
import { absoluteLinks } from './html.ts'
import {
  absolute,
  element,
  instant,
  iso,
  servedAt,
  siteBase,
  xml,
  type DateLike
} from './shared.ts'

export interface FeedAuthor {
  name: string
  email?: string | undefined
  /** Their page, absolute or relative to the site: `/about`. */
  url?: string | undefined
}

/** A file that belongs to an item: a podcast episode, a video, a PDF. */
export interface FeedEnclosure {
  url: string
  /** Its MIME type, such as `audio/mpeg`. */
  type: string
  /** Its size in bytes. RSS requires one, and `0` says it is not known. */
  length?: number | undefined
}

export interface FeedItem {
  title: string
  /** The page, absolute or relative to the site: `/blog/hello`. */
  url: string
  /**
   * What identifies the item for good. Defaults to `url`.
   *
   * A reader that has not seen an id before shows the item as new, so set this
   * when a page may move. Atom requires a URI, such as `urn:uuid:…` or the
   * page's first address.
   */
  id?: string | undefined
  /** When it was published. Atom requires one, or `updated`. */
  date?: DateLike | undefined
  /** When it last changed in a way a reader should know about. */
  updated?: DateLike | undefined
  /** A sentence or two, as plain text. */
  summary?: string | undefined
  /**
   * The whole item, as HTML. Links and images in it are made absolute, since a
   * feed reader shows it away from the site. The `content` of a document is its
   * Markdown: pass what `ctx.markdown()` returned.
   */
  content?: string | undefined
  /** Defaults to the feed's `author`. */
  author?: FeedAuthor | readonly FeedAuthor[] | undefined
  tags?: readonly string[] | undefined
  /** The main image. */
  image?: string | undefined
  enclosure?: FeedEnclosure | undefined
}

/** Where to write one format. */
export type FeedOutput =
  | string
  | {
      /** Relative to the project root. */
      file: string
      /**
       * The address it is served at, which the feed names as its own. Worked
       * out for a file in `public/` or `static/`.
       */
      url?: string | undefined
    }

export interface FeedOptions {
  /** The site's full address, such as `https://example.com`. */
  url: string
  title: string
  description?: string | undefined
  /** The language of the site, such as `en` or `pt-BR`. */
  language?: string | undefined
  /** Who writes it. Atom requires one here, or one on every item. */
  author?: FeedAuthor | readonly FeedAuthor[] | undefined
  copyright?: string | undefined
  /** A square image for the feed. */
  icon?: string | undefined
  /**
   * What is in it, in any order: the newest are written first.
   *
   * ```ts
   * items: ctx =>
   *   ctx.documents(posts).map(post => ({ title: post.title, url: post.url, date: post.date }))
   * ```
   */
  items: (ctx: AfterBuildContext) => readonly FeedItem[] | Promise<readonly FeedItem[]>
  /**
   * How many items to keep, newest first. Default 50: readers fetch the whole
   * file over and over, and remember what they have seen.
   */
  limit?: number | undefined
  /** RSS 2.0, such as `public/feed.xml`. */
  rss?: FeedOutput | undefined
  /** Atom 1.0, such as `public/atom.xml`. */
  atom?: FeedOutput | undefined
  /** JSON Feed 1.1, such as `public/feed.json`. */
  json?: FeedOutput | undefined
}

const FORMATS = ['rss', 'atom', 'json'] as const

/** An item with every link resolved and every date read. */
interface Item {
  title: string
  url: string
  id: string
  date: Date | undefined
  updated: Date | undefined
  summary: string | undefined
  content: string | undefined
  authors: readonly FeedAuthor[]
  tags: readonly string[]
  image: string | undefined
  enclosure: (FeedEnclosure & { length: number }) | undefined
}

interface Channel {
  title: string
  description: string | undefined
  language: string | undefined
  copyright: string | undefined
  icon: string | undefined
  home: string
  /** The address of the file being written, if it is known. */
  self: string | undefined
  authors: readonly FeedAuthor[]
  /** When the newest item last changed. Undefined when none has a date. */
  updated: Date | undefined
  items: readonly Item[]
}

/**
 * RSS, Atom and JSON Feed, from the same items.
 *
 * Nothing in the files comes from the clock, so a build that changes no post
 * changes no feed.
 */
export function feed(options: FeedOptions): AfterBuildHook {
  const base = siteBase(options.url, 'feed')
  const outputs = FORMATS.flatMap(format => {
    const given = options[format]
    if (given === undefined) return []
    const { file, url } = typeof given === 'string' ? { file: given, url: undefined } : given
    const self = url === undefined ? servedAt(file, base) : absolute(url, base, `feed: ${format}`)
    return [{ format, file, self }]
  })
  if (outputs.length === 0) {
    throw new Error(
      "feed: nothing to write. Set `rss`, `atom` or `json` to a file, such as rss: 'public/feed.xml'"
    )
  }
  const limit = options.limit ?? 50
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`feed: \`limit\` must be a whole number above 0, got ${String(options.limit)}`)
  }
  const authors = people(options.author, base)

  return async (ctx: AfterBuildContext) => {
    const all = (await options.items(ctx)).map(item => resolveItem(item, base, authors))
    // Newest first, and those without a date last. The sort is stable, so
    // items of one day keep the order they came in.
    const items = all.sort((a, b) => when(b) - when(a)).slice(0, limit)
    warnOnRepeated(ctx, items)
    warnOnMarkdown(ctx, items)

    const newest = Math.max(
      ...items.map(item => (item.updated ?? item.date)?.getTime() ?? -Infinity)
    )
    const channel: Omit<Channel, 'self'> = {
      title: options.title,
      description: options.description,
      language: options.language,
      copyright: options.copyright,
      icon: options.icon === undefined ? undefined : absolute(options.icon, base, 'feed: icon'),
      home: base.href,
      authors,
      updated: Number.isFinite(newest) ? new Date(newest) : undefined,
      items
    }
    // All of them before any is written, so an item Atom refuses does not
    // leave a new RSS file beside an old Atom one.
    const rendered = outputs.map(({ format, file, self }) => ({
      file,
      text: RENDER[format]({ ...channel, self })
    }))
    for (const { file, text } of rendered) await ctx.writeFile(file, text)
    const left = all.length - items.length
    ctx.logger.info(
      `feed: ${items.length} item(s)${left > 0 ? `, ${left} older left out,` : ''} to ${rendered.map(r => r.file).join(', ')}`
    )
  }
}

// Not 0, which is 1970: a letter from 1965 came after the items without a date.
const when = (item: Item): number => (item.date ?? item.updated)?.getTime() ?? -Infinity

function people(author: FeedOptions['author'], base: URL): readonly FeedAuthor[] {
  if (author === undefined) return []
  const list = Array.isArray(author) ? (author as readonly FeedAuthor[]) : [author as FeedAuthor]
  return list.map(({ name, email, url }) => ({
    name,
    email,
    url: url === undefined ? undefined : absolute(url, base, `feed: url of the author ${name}`)
  }))
}

function resolveItem(item: FeedItem, base: URL, authors: readonly FeedAuthor[]): Item {
  if (typeof item.url !== 'string' || item.url === '') {
    throw new Error(`feed: the item ${JSON.stringify(item.title)} has no \`url\``)
  }
  const url = absolute(item.url, base, 'feed')
  const own = people(item.author, base)
  const { enclosure } = item
  return {
    title: item.title,
    url,
    id: item.id ?? url,
    date: item.date === undefined ? undefined : instant(item.date, `feed: date of ${url}`),
    updated:
      item.updated === undefined ? undefined : instant(item.updated, `feed: updated of ${url}`),
    summary: item.summary,
    content: item.content === undefined ? undefined : absoluteLinks(item.content, url),
    authors: own.length > 0 ? own : authors,
    tags: item.tags ?? [],
    image:
      item.image === undefined ? undefined : absolute(item.image, base, `feed: image of ${url}`),
    enclosure:
      enclosure === undefined
        ? undefined
        : {
            url: absolute(enclosure.url, base, `feed: enclosure of ${url}`),
            type: enclosure.type,
            length: enclosure.length ?? 0
          }
  }
}

/** A reader keeps one item per id, so the second of two is never seen. */
function warnOnRepeated(ctx: AfterBuildContext, items: readonly Item[]): void {
  const seen = new Set<string>()
  const said = new Set<string>()
  for (const { id } of items) {
    if (seen.has(id) && !said.has(id)) {
      said.add(id)
      ctx.logger.warn(`feed: two items have the id ${id}, so readers show only one of them`)
    }
    seen.add(id)
  }
}

/**
 * A document's own `content` is its Markdown, and passing the document as it
 * is puts that where readers expect HTML: one paragraph, with the `#` and `**`
 * in it. Anything a renderer returns has a tag.
 */
function warnOnMarkdown(ctx: AfterBuildContext, items: readonly Item[]): void {
  const bare = items.filter(({ content }) => content?.trim() && !/<[a-z]/i.test(content))
  if (bare.length === 0) return
  const more = bare.length > 1 ? ` and of ${bare.length - 1} more` : ''
  ctx.logger.warn(
    `feed: the \`content\` of ${bare[0]!.url}${more} has no HTML in it. If it is Markdown, pass what \`ctx.markdown()\` returned, or leave it out.`
  )
}

const RENDER: Record<(typeof FORMATS)[number], (channel: Channel) => string> = { rss, atom, json }

function rss(channel: Channel): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/">',
    '  <channel>',
    `    ${element('title', channel.title)}`,
    `    ${element('link', channel.home)}`,
    // Required, so a feed without one says its title again.
    `    ${element('description', channel.description ?? channel.title)}`
  ]
  if (channel.language) lines.push(`    ${element('language', channel.language)}`)
  if (channel.copyright) lines.push(`    ${element('copyright', channel.copyright)}`)
  if (channel.updated) {
    lines.push(`    ${element('lastBuildDate', channel.updated.toUTCString())}`)
  }
  if (channel.self) {
    lines.push(
      `    ${element('atom:link', undefined, { href: channel.self, rel: 'self', type: 'application/rss+xml' })}`
    )
  }
  if (channel.icon) {
    lines.push(
      '    <image>',
      `      ${element('url', channel.icon)}`,
      `      ${element('title', channel.title)}`,
      `      ${element('link', channel.home)}`,
      '    </image>'
    )
  }
  for (const item of channel.items) {
    lines.push('    <item>', `      ${element('title', item.title)}`)
    lines.push(`      ${element('link', item.url)}`)
    lines.push(
      `      ${element('guid', item.id, { isPermaLink: item.id === item.url ? undefined : 'false' })}`
    )
    if (item.date) lines.push(`      ${element('pubDate', item.date.toUTCString())}`)
    for (const author of item.authors) lines.push(`      ${element('dc:creator', author.name)}`)
    for (const tag of item.tags) lines.push(`      ${element('category', tag)}`)
    if (item.summary !== undefined) {
      lines.push(`      ${element('description', asHtml(item.summary))}`)
    }
    if (item.content !== undefined) lines.push(`      ${element('content:encoded', item.content)}`)
    if (item.enclosure) {
      const { url, type, length } = item.enclosure
      lines.push(`      ${element('enclosure', undefined, { url, length: String(length), type })}`)
    }
    if (item.image) {
      lines.push(
        `      ${element('media:content', undefined, { url: item.image, medium: 'image' })}`
      )
    }
    lines.push('    </item>')
  }
  lines.push('  </channel>', '</rss>', '')
  return lines.join('\n')
}

/**
 * Plain text for a place that readers take as HTML, as they do an RSS
 * description. "Use <details>" would otherwise show as "Use".
 */
function asHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
}

function atom(channel: Channel): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/"${channel.language ? ` xml:lang="${xml(channel.language)}"` : ''}>`,
    // Its own address, since a site may have several feeds.
    `  ${element('id', channel.self ?? channel.home)}`,
    `  ${element('title', channel.title)}`
  ]
  if (channel.description) lines.push(`  ${element('subtitle', channel.description)}`)
  // Required. A feed with nothing in it has never been updated, and the clock
  // would give it a new date on every build.
  lines.push(`  ${element('updated', iso(channel.updated ?? new Date(0)))}`)
  lines.push(`  ${element('link', undefined, { href: channel.home, rel: 'alternate' })}`)
  if (channel.self) {
    lines.push(
      `  ${element('link', undefined, { href: channel.self, rel: 'self', type: 'application/atom+xml' })}`
    )
  }
  lines.push(...channel.authors.flatMap(author => atomAuthor(author, '  ')))
  if (channel.copyright) lines.push(`  ${element('rights', channel.copyright)}`)
  if (channel.icon) lines.push(`  ${element('icon', channel.icon)}`)
  for (const item of channel.items) {
    const updated = item.updated ?? item.date
    if (updated === undefined) {
      throw new Error(`feed: ${item.url} has no \`date\`, and Atom requires one on every item`)
    }
    if (item.authors.length === 0) {
      throw new Error(
        `feed: ${item.url} has no author, and Atom requires one. Set \`author\` on the feed or on the item.`
      )
    }
    if (!/^[a-z][a-z\d+.-]*:/i.test(item.id)) {
      throw new Error(
        `feed: the id ${JSON.stringify(item.id)} is not a URI, which Atom requires. ` +
          'Leave `id` out to use the URL, or write one such as "urn:uuid:…".'
      )
    }
    lines.push(
      '  <entry>',
      `    ${element('id', item.id)}`,
      `    ${element('title', item.title)}`,
      `    ${element('link', undefined, { href: item.url, rel: 'alternate', type: 'text/html' })}`
    )
    if (item.date) lines.push(`    ${element('published', iso(item.date))}`)
    lines.push(`    ${element('updated', iso(updated))}`)
    // The feed's own authors stand for every entry that names none.
    if (item.authors !== channel.authors) {
      lines.push(...item.authors.flatMap(author => atomAuthor(author, '    ')))
    }
    for (const tag of item.tags) lines.push(`    ${element('category', undefined, { term: tag })}`)
    if (item.summary !== undefined) lines.push(`    ${element('summary', item.summary)}`)
    if (item.content !== undefined) {
      lines.push(`    ${element('content', item.content, { type: 'html' })}`)
    }
    if (item.enclosure) {
      const { url, type, length } = item.enclosure
      lines.push(
        `    ${element('link', undefined, { href: url, rel: 'enclosure', type, length: length > 0 ? String(length) : undefined })}`
      )
    }
    if (item.image) {
      lines.push(`    ${element('media:content', undefined, { url: item.image, medium: 'image' })}`)
    }
    lines.push('  </entry>')
  }
  lines.push('</feed>', '')
  return lines.join('\n')
}

function atomAuthor(author: FeedAuthor, indent: string): string[] {
  const lines = [`${indent}<author>`, `${indent}  ${element('name', author.name)}`]
  if (author.url) lines.push(`${indent}  ${element('uri', author.url)}`)
  if (author.email) lines.push(`${indent}  ${element('email', author.email)}`)
  return [...lines, `${indent}</author>`]
}

function json(channel: Channel): string {
  const authors = (list: readonly FeedAuthor[]): object[] | undefined =>
    list.length === 0
      ? undefined
      : list.map(a => ({ name: a.name, url: a.url ?? (a.email ? `mailto:${a.email}` : undefined) }))
  // `undefined` members are left out by JSON.stringify, which is what the
  // format wants for one that is not known.
  return `${JSON.stringify(
    {
      version: 'https://jsonfeed.org/version/1.1',
      title: channel.title,
      home_page_url: channel.home,
      feed_url: channel.self,
      description: channel.description,
      icon: channel.icon,
      language: channel.language,
      authors: authors(channel.authors),
      items: channel.items.map(item => ({
        id: item.id,
        url: item.url,
        title: item.title,
        content_html: item.content,
        // An item needs one of the two contents.
        content_text: item.content === undefined ? (item.summary ?? item.title) : undefined,
        summary: item.summary,
        image: item.image,
        date_published: item.date && iso(item.date),
        date_modified: item.updated && iso(item.updated),
        authors: item.authors === channel.authors ? undefined : authors(item.authors),
        tags: item.tags.length > 0 ? item.tags : undefined,
        attachments: item.enclosure && [
          {
            url: item.enclosure.url,
            mime_type: item.enclosure.type,
            size_in_bytes: item.enclosure.length > 0 ? item.enclosure.length : undefined
          }
        ]
      }))
    },
    null,
    2
  )}\n`
}
