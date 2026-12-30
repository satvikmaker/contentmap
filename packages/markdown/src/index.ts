import { Marked, type MarkedExtension, type Token } from 'marked'
import type { Renderer, RenderInput } from 'contentmap'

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
  const { renderer, hooks } = headingIdExtension()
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

function headingIdExtension(): Required<Pick<MarkedExtension, 'renderer' | 'hooks'>> {
  const seen = new Map<string, number>()
  return {
    hooks: {
      preprocess(source: string) {
        seen.clear()
        return source
      },
      // marked passes a heading written as HTML through as written, so it
      // has no id, and the TOC, which core reads from this HTML, linked it
      // to one it made up. It gets one here, once marked's own headings have
      // taken theirs, as rehype-slug does for raw HTML in @contentmap/unified.
      // Code is escaped by now, so only real tags match.
      postprocess(html: string) {
        return html.replace(RAW_HEADING, (whole, depth: string, attrs = '', inner: string) => {
          if (/\sid\s*=/i.test(attrs)) return whole
          const text = decodeEntities(inner.replace(/<[^>]*>/g, '')).trim()
          if (text === '') return whole
          return `<h${depth} id="${escapeAttr(uniqueSlug(text, seen))}"${attrs}>${inner}</h${depth}>`
        })
      }
    },
    renderer: {
      heading(token) {
        const text = textOf(token.tokens).trim()
        const id = uniqueSlug(text, seen)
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
 * A heading as a reader sees it, for its id.
 *
 * Read from the tokens. Deleting every `*`, `_` and `~` from the source took
 * the underscores out of `snake_case` with the emphasis marks, and left the
 * tags of inline HTML in: `Press <kbd>Esc</kbd>` got the id
 * `press-kbdesckbd`.
 */
function textOf(tokens: readonly Token[]): string {
  let text = ''
  for (const token of tokens) {
    if (token.type === 'html') continue
    if (token.type === 'br') text += ' '
    else if (token.type === 'text' || token.type === 'escape' || token.type === 'codespan') {
      text += decodeEntities((token as { text: string }).text)
    } else if (token.type === 'image') text += (token as { text: string }).text
    else if ('tokens' in token && token.tokens) text += textOf(token.tokens)
    // An extension's own token. What it renders may say everything twice, as
    // KaTeX does, so its source it is.
    else text += token.raw.replace(/[*~`]/g, '')
  }
  return text
}

function slugify(text: string): string {
  return (
    text
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[\u0300-\u036f]/g, '')
      // Put back together what NFKD took apart: it splits a Korean syllable into
      // its letters, and a link typed by hand no longer matched the id.
      .normalize('NFC')
      // What picks an emoji's style is a mark too, and invisible in a link.
      .replace(/[\ufe00-\ufe0f]/g, '')
      // Other marks stay (Mn, Mc). In Hindi, Thai or Japanese they are vowels
      // and consonants, and without them the id is a different word.
      .replace(/[^\p{L}\p{Mn}\p{Mc}\p{N}\s_-]/gu, '')
      .trim()
      .replace(/\s+/g, '-')
  )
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

/** An `<h1>`…`<h6>` element in rendered HTML: depth, attributes, content. */
const RAW_HEADING = /<h([1-6])(\s[^>]*)?>([\s\S]*?)<\/h\1>/gi

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole
    const code =
      name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

export default markdown
