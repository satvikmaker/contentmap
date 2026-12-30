import type { AfterBuildContext, AfterBuildHook } from 'contentmap'
import { absolute, element, instant, iso, servedAt, siteBase, type DateLike } from './shared.ts'

export interface SitemapUrl {
  /** The page, absolute or relative to the site: `/blog/hello`. */
  url: string
  /**
   * When the page last changed in a way that matters. Search engines stop
   * trusting the dates of a site where every page changes with every deploy,
   * so leave it out rather than use the build time.
   */
  lastmod?: DateLike | undefined
  /** Images on the page. */
  images?: readonly string[] | undefined
  /**
   * The same page in other languages, by language code: `{ de: '/de/hallo' }`.
   * List the page itself too, and `x-default` if there is one.
   */
  alternates?: Record<string, string> | undefined
}

export interface SitemapOptions {
  /** The site's full address, such as `https://example.com`. */
  url: string
  /**
   * Every page to list. A string is a page without a `lastmod`.
   *
   * ```ts
   * urls: ctx => ['/', '/about', ...ctx.documents(posts).map(post => ({ url: post.url, lastmod: post.updated }))]
   * ```
   */
  urls: (
    ctx: AfterBuildContext
  ) => readonly (string | SitemapUrl)[] | Promise<readonly (string | SitemapUrl)[]>
  /** Where to write it, relative to the project root. Default `public/sitemap.xml`. */
  file?: string | undefined
}

/** What one file may hold, from the protocol. */
const MAX_URLS = 50_000
const MAX_BYTES = 50 * 1024 * 1024

const OPEN = '<?xml version="1.0" encoding="UTF-8"?>\n'
const NAMESPACE = 'http://www.sitemaps.org/schemas/sitemap/0.9'

/**
 * `sitemap.xml`, for search engines.
 *
 * A site past the protocol's 50,000 pages or 50 MB gets `sitemap-1.xml`,
 * `sitemap-2.xml` and so on, and an index of them under the name asked for,
 * so the address to submit stays the same.
 */
export function sitemap(options: SitemapOptions): AfterBuildHook {
  const base = siteBase(options.url, 'sitemap')
  const file = options.file ?? 'public/sitemap.xml'

  return async (ctx: AfterBuildContext) => {
    const seen = new Set<string>()
    const parts: { entries: string[]; bytes: number; newest: Date | undefined }[] = []
    const outside: string[] = []
    let images = false
    let alternates = false

    for (const [i, given] of (await options.urls(ctx)).entries()) {
      const page = typeof given === 'string' ? { url: given } : given
      const url = absolute(page.url, base, `sitemap: number ${i + 1} of \`urls\``)
      if (seen.has(url)) {
        ctx.logger.warn(`sitemap: ${url} is listed twice, so the second is left out`)
        continue
      }
      seen.add(url)
      if (!`${url}/`.startsWith(base.href)) outside.push(url)

      const lastmod =
        page.lastmod === undefined ? undefined : instant(page.lastmod, `sitemap: lastmod of ${url}`)
      const lines = [`    ${element('loc', url)}`]
      if (lastmod) lines.push(`    ${element('lastmod', day(lastmod))}`)
      for (const [hreflang, href] of Object.entries(page.alternates ?? {})) {
        alternates = true
        lines.push(
          `    ${element('xhtml:link', undefined, { rel: 'alternate', hreflang, href: absolute(href, base, `sitemap: alternates of ${url}`) })}`
        )
      }
      for (const image of page.images ?? []) {
        images = true
        const loc = element('image:loc', absolute(image, base, `sitemap: images of ${url}`))
        lines.push(`    <image:image>${loc}</image:image>`)
      }
      const entry = `  <url>\n${lines.join('\n')}\n  </url>\n`
      const bytes = Buffer.byteLength(entry)

      let part = parts.at(-1)
      // 1 KB for what goes around the entries.
      if (!part || part.entries.length === MAX_URLS || part.bytes + bytes > MAX_BYTES - 1024) {
        part = { entries: [], bytes: 0, newest: undefined }
        parts.push(part)
      }
      part.entries.push(entry)
      part.bytes += bytes
      if (lastmod && (!part.newest || lastmod > part.newest)) part.newest = lastmod
    }

    if (outside.length > 0) {
      // The protocol's rule: a sitemap speaks for what is below it. A site at
      // `/blog` that lists `/about` means a page of whoever has the root.
      const more = outside.length > 1 ? ` and ${outside.length - 1} more are` : ' is'
      ctx.logger.warn(
        `sitemap: ${outside[0]}${more} not below ${base.href}, so search engines ignore ${outside.length > 1 ? 'them' : 'it'} here`
      )
    }

    const spaces =
      `xmlns="${NAMESPACE}"` +
      (alternates ? ' xmlns:xhtml="http://www.w3.org/1999/xhtml"' : '') +
      (images ? ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"' : '')
    const urlset = (entries: readonly string[]): string =>
      `${OPEN}<urlset ${spaces}>\n${entries.join('')}</urlset>\n`

    if (parts.length <= 1) {
      await ctx.writeFile(file, urlset(parts[0]?.entries ?? []))
    } else {
      const index: string[] = []
      for (const [i, part] of parts.entries()) {
        const name = file.replace(/(\.xml)?$/i, `-${i + 1}$1`)
        // Beside the index, so where one is served says where the others are.
        const loc = servedAt(name, base) ?? new URL(name.split(/[\\/]/).pop()!, base).href
        await ctx.writeFile(name, urlset(part.entries))
        index.push(
          `  <sitemap>\n    ${element('loc', loc)}\n${part.newest ? `    ${element('lastmod', day(part.newest))}\n` : ''}  </sitemap>\n`
        )
      }
      await ctx.writeFile(
        file,
        `${OPEN}<sitemapindex xmlns="${NAMESPACE}">\n${index.join('')}</sitemapindex>\n`
      )
    }
    ctx.logger.info(`sitemap: ${seen.size} page(s) to ${file}`)
  }
}

/** A date without a time of day stays one. */
function day(date: Date): string {
  return iso(date).replace('T00:00:00Z', '')
}
