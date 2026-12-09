import { Marked, type MarkedExtension } from 'marked'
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
  // across documents builds once.
  const perCall = new WeakMap<object, Marked>()

  return {
    name: 'marked',
    /**
     * `callOptions` is what a transform passes as `ctx.markdown({ renderer })`:
     * `markdown()` options for this call, over the configured ones, as
     * `ctx.mdx(options)` does for MDX.
     */
    toHtml(input: RenderInput, callOptions?: unknown): string {
      if (callOptions === undefined) return configured.parse(input.body) as string
      const call = perCallOptions(callOptions)
      let marked = perCall.get(call)
      if (!marked) {
        marked = create({ ...options, ...call })
        perCall.set(call, marked)
      }
      return marked.parse(input.body) as string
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
  if (options.extensions) marked.use(...options.extensions)
  if (options.headingIds ?? true) marked.use(headingIdExtension())
  return marked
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

function headingIdExtension(): MarkedExtension {
  const seen = new Map<string, number>()
  return {
    hooks: {
      preprocess(source: string) {
        seen.clear()
        return source
      }
    },
    renderer: {
      heading(token) {
        const text = stripInline(token.text)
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

/** Remove inline markdown so a heading slug matches its visible text. */
function stripInline(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`]/g, '')
    .trim()
}

function slugify(text: string): string {
  return text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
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

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

export default markdown
