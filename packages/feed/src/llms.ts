import type { AfterBuildContext, AfterBuildHook } from 'contentmap'
import { absolute, siteBase } from './shared.ts'

export interface LlmsLink {
  title: string
  /** The page, absolute or relative to the site: `/docs/install`. */
  url: string
  /** What the page is for, in a sentence. */
  description?: string | undefined
  /**
   * The page as Markdown, for `full`. The source is the best there is: pass
   * the `content` field, or whatever part of it should reach a model.
   */
  content?: string | undefined
}

export interface LlmsSection {
  /** `Optional` has a meaning: a model short of room may skip that section. */
  title: string
  links: readonly LlmsLink[]
}

export interface LlmsOptions {
  /** The site's full address, such as `https://example.com`. */
  url: string
  /** The name of the site or project. */
  title: string
  /** What it is, in a sentence or two. */
  summary?: string | undefined
  /** Anything else worth knowing first, as Markdown without headings. */
  details?: string | undefined
  /**
   * The pages, in the order a reader should meet them.
   *
   * ```ts
   * sections: ctx => [
   *   { title: 'Docs', links: ctx.documents(docs).map(d => ({ title: d.title, url: d.url, description: d.summary })) }
   * ]
   * ```
   */
  sections: (ctx: AfterBuildContext) => readonly LlmsSection[] | Promise<readonly LlmsSection[]>
  /** Where to write it, relative to the project root. Default `public/llms.txt`. */
  file?: string | undefined
  /** Also write every page's `content` into one file, such as `public/llms-full.txt`. */
  full?: string | undefined
}

/**
 * `llms.txt`: a map of the site for language models, as llmstxt.org describes
 * it, and `llms-full.txt`, which holds the pages themselves.
 *
 * Only what the options return is written, so which fields reach a model is
 * decided in one place, in the config.
 */
export function llms(options: LlmsOptions): AfterBuildHook {
  const base = siteBase(options.url, 'llms')
  const file = options.file ?? 'public/llms.txt'

  return async (ctx: AfterBuildContext) => {
    const sections = (await options.sections(ctx)).map(section => ({
      title: line(section.title),
      links: section.links.map(link => ({
        ...link,
        title: line(link.title),
        url: absolute(link.url, base, `llms: the url of ${JSON.stringify(link.title)}`)
      }))
    }))

    const intro = [`# ${line(options.title)}`]
    if (options.summary) intro.push(`> ${line(options.summary)}`)
    if (options.details) intro.push(options.details.trim())

    const map = [...intro]
    for (const { title, links } of sections) {
      // A heading over nothing says there is something to find.
      if (links.length === 0) continue
      const items = links.map(link => {
        // `]` would end the link's text, and a `)` in the URL the link.
        const text = link.title.replace(/[[\]\\]/g, '\\$&')
        const url = link.url.replace(/[()]/g, ch => (ch === '(' ? '%28' : '%29'))
        return `- [${text}](${url})${link.description ? `: ${line(link.description)}` : ''}`
      })
      map.push(`## ${title}\n\n${items.join('\n')}`)
    }
    await ctx.writeFile(file, `${map.join('\n\n')}\n`)

    const pages = sections.flatMap(section => section.links)
    if (options.full !== undefined) {
      const whole = pages.filter(page => page.content !== undefined)
      if (whole.length === 0 && pages.length > 0) {
        ctx.logger.warn(
          `llms: no page has a \`content\`, so ${options.full} holds none. Return one with each link.`
        )
      }
      const bodies = whole.map(
        page => `# ${page.title}\n\nSource: ${page.url}\n\n${body(page.content!, page.title)}`
      )
      await ctx.writeFile(options.full, `${[...intro, ...bodies].join('\n\n').trimEnd()}\n`)
    }
    ctx.logger.info(
      `llms: ${pages.length} page(s) to ${file}${options.full === undefined ? '' : ` and ${options.full}`}`
    )
  }
}

/** On one line, where a line break would end the heading, quote or list item. */
function line(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

/** A page without the title it opens with, which is already above it. */
function body(content: string, title: string): string {
  const text = content.trim()
  const first = /^# +(.+?) *#*(?:\r?\n|$)/.exec(text)
  return first && line(first[1]!) === title ? text.slice(first[0].length).trim() : text
}
