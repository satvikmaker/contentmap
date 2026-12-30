import { htmlToHeadings, htmlToPlain, slugify } from 'contentmap'
import type { Renderer, RenderInput } from 'contentmap'
import { Marked, type MarkedExtension, type Token } from 'marked'

export interface MarkdownOptions {
  /** GitHub Flavored Markdown. Default true. */
  gfm?: boolean
  /** Convert single newlines to <br>. Default false, matching CommonMark. */
  breaks?: boolean
  /** Add an `id` to every heading so anchors and the TOC agree. Default true. */
  headingIds?: boolean
  /** marked extensions, applied in order. */
  extensions?: readonly MarkedExtension[]
}

/**
 * The default contentmap renderer.
 *
 * marked is one package with zero transitive dependencies, which is the whole
 * argument: a content tool's renderer is the component most likely to be
 * load-bearing for correctness, and this one has nothing underneath it to
 * audit. Reach for `@contentmap/unified` when you need the remark ecosystem.
 */
export function markdown(options: MarkdownOptions = {}): Renderer {
  const configured = create(options)
  // One instance per options object a transform passes, so a constant reused
  // across documents builds once. With the options it was built from, since
  // the object may have been changed since.
  const perCall = new WeakMap<object, { marked: Marked; from: MarkdownOptions }>()

  return {
    name: 'marked',
    /**
     * `callOptions` is what a transform passes as `ctx.markdown({ renderer })`:
     * `markdown()` options for this call, over the configured ones, as
     * `ctx.mdx(options)` does for MDX.
     */
    toHtml(input: RenderInput, callOptions?: unknown): string {
      if (callOptions === undefined) return alone(configured, options).parse(input.body) as string
      const call = perCallOptions(callOptions)
      const from = { ...options, ...call }
      let known = perCall.get(call)
      if (!known || !same(known.from, from)) {
        known = { marked: create(from), from }
        perCall.set(call, known)
      }
      return alone(known.marked, from).parse(input.body) as string
    }
    // No `headings()`: core derives the table of contents from this HTML,
    // through the render it already memoises. A second reading of the
    // source disagreed with the HTML wherever it read markdown differently
    // from marked — setext headings, headings in a blockquote, inline code —
    // and every disagreement was a TOC link to an anchor that did not exist.
  }
}

function create(options: MarkdownOptions): Marked {
  const marked = new Marked({
    gfm: options.gfm ?? true,
    breaks: options.breaks ?? false,
    async: false
  })
  const { renderer, hooks } = headingIdExtension(marked)
  const headingIds = options.headingIds ?? true
  // marked asks the renderer added last first, so this one goes in before the
  // extensions: one that renders headings itself is the one to ask. Its
  // headings get an id from the hooks, unless it wrote one.
  if (headingIds) marked.use({ renderer })
  if (options.extensions) marked.use(...options.extensions)
  if (headingIds) marked.use({ hooks })
  return marked
}

/**
 * An instance no other document is part-way through.
 *
 * Rendering is synchronous, so one instance serves every document in turn,
 * until an extension is async: marked then waits between reading a document
 * and rendering it, another document starts, and the two would share the
 * heading ids taken so far.
 */
function alone(marked: Marked, options: MarkdownOptions): Marked {
  return marked.defaults.async ? create(options) : marked
}

/** Do these set every option to the same value? */
function same(a: MarkdownOptions, b: MarkdownOptions): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof MarkdownOptions>
  return [...keys].every(key => a[key] === b[key])
}

/** What `ctx.markdown({ renderer })` handed over, checked to be options at all. */
function perCallOptions(value: unknown): MarkdownOptions & object {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(
      `markdown(): ctx.markdown({ renderer }) takes markdown() options, such as { breaks: true }; got ${
        value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value
      }`
    )
  }
  return value as MarkdownOptions
}

function headingIdExtension(marked: Marked): Required<Pick<MarkedExtension, 'renderer' | 'hooks'>> {
  const seen = new Map<string, number>()
  return {
    hooks: {
      preprocess(source: string) {
        seen.clear()
        return source
      },
      // An id somebody gave a heading written as HTML is that heading's,
      // wherever it is. `## Intro` above or below `<h2 id="intro">` had it
      // too, and a link went to whichever came first.
      processAllTokens(tokens) {
        marked.walkTokens(tokens, token => {
          if (token.type === 'html') for (const id of ownIds(token.raw)) seen.set(id, 0)
        })
        return tokens
      },
      // marked passes a heading written as HTML through as written, so it
      // has no id, and the TOC, which core reads from this HTML, linked it
      // to one it made up. It gets one here, once marked's own headings have
      // taken theirs, as rehype-slug does for raw HTML in @contentmap/unified.
      // Code is escaped by now, so only real tags match.
      postprocess(html: string) {
        return html.replace(MARKUP, (whole, _text, depth?: string, attrs = '', inner = '') => {
          if (depth === undefined || hasId(attrs)) return whole
          const text = htmlToPlain(inner)
          if (text === '') return whole
          return `<h${depth} id="${escapeAttr(uniqueSlug(text, seen))}"${attrs}>${inner}</h${depth}>`
        })
      }
    },
    renderer: {
      heading(token) {
        const id = uniqueSlug(htmlToPlain(shown(token.tokens)), seen)
        // `this.parser` renders inline markup inside the heading.
        const inner = (
          this as unknown as { parser: { parseInline(t: unknown): string } }
        ).parser.parseInline(token.tokens)
        return `<h${token.depth} id="${escapeAttr(id)}">${inner}</h${token.depth}>\n`
      }
    }
  }
}

/**
 * What a heading shows, as HTML, for its id to be made from.
 *
 * Read from the tokens. Taking the markdown out of the source by hand left
 * some of it in: `## Q&amp;A` got the id `qampa`, and `## Setup <a id="old">`
 * one with the tag in it. An image counts as its alt text, and a token of an
 * extension as its source, since what it renders may show it twice, as KaTeX
 * does for a formula.
 */
function shown(tokens: readonly Token[]): string {
  return tokens
    .map(token => {
      if (token.type === 'html') return ''
      if (token.type === 'br') return ' '
      if (token.type === 'image') return escapeAttr(token.text)
      if ('tokens' in token && token.tokens) return shown(token.tokens)
      // Entities are still as written in text, and nowhere else.
      if (token.type === 'text') return token.text.replace(/</g, '&lt;')
      return escapeAttr('text' in token && typeof token.text === 'string' ? token.text : token.raw)
    })
    .join('')
}

/**
 * A slug no earlier heading in the document has, as github-slugger makes it.
 *
 * Counting repeats of the base alone gave `## Intro`, `## Intro`, `## Intro 1`
 * the ids `intro`, `intro-1`, `intro-1`: two headings with one id, and a TOC
 * link that lands on the wrong one. Every id handed out is taken, so a
 * suffixed one is skipped past.
 */
function uniqueSlug(text: string, seen: Map<string, number>): string {
  const base = slugify(text) || 'section'
  let id = base
  while (seen.has(id)) {
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    id = `${base}-${count}`
  }
  seen.set(id, 0)
  return id
}

/** What stands between a tag's name and its `>`, which a quoted value may hold. */
const ATTRIBUTES = /(?:[^<>=]|=\s*(?:"[^"]*"|'[^']*'|(?=[^\s"'])))*/.source

/**
 * An `<h1>`…`<h6>` element in rendered HTML: depth, attributes, content.
 *
 * Or, with no depth, something no heading is looked for in: a comment, an
 * element whose content is text, or another tag. An id put into the string of
 * `el.innerHTML = "<h2>Hi</h2>"` ended that string, and the script with it.
 */
const MARKUP = new RegExp(
  [
    '<!--[\\s\\S]*?(?:-->|$)',
    `<(script|style|textarea|title)(?=[\\s>])${ATTRIBUTES}>[\\s\\S]*?</\\1`,
    `<h([1-6])(\\s${ATTRIBUTES})?>([\\s\\S]*?)</h\\2>`,
    `<[a-z]${ATTRIBUTES}>`
  ].join('|'),
  'gi'
)

/** A quoted attribute value. */
const VALUE = /=\s*(?:"[^"]*"|'[^']*')/g

const hasId = (attributes: string): boolean => /\sid\s*=/i.test(attributes.replace(VALUE, '='))

const HEADING_TAG = new RegExp(`^<h[1-6](\\s${ATTRIBUTES})>`, 'i')

/** The ids headings have of their own in a piece of HTML, which may end inside one. */
function ownIds(html: string): string[] {
  if (!/<h[1-6]\s/i.test(html)) return []
  return [...html.matchAll(MARKUP)].flatMap(([whole]) => {
    const [tag, attributes = ''] = HEADING_TAG.exec(whole) ?? []
    return hasId(attributes) ? htmlToHeadings(`${tag}x</h1>`).map(({ id }) => id) : []
  })
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

export default markdown
