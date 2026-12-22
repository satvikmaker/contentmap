/**
 * The tags of an HTML fragment, in one pass.
 *
 * A scanner rather than a regular expression, because what ends a tag depends
 * on what came before it: a `>` inside a quoted value does not, and nothing
 * inside a comment or a script is a tag at all. The expressions this replaces
 * got each of those wrong somewhere, and took quadratic time over a tag that
 * is never closed.
 */
export interface Tag {
  /** Lower-cased. Empty for a comment, a doctype or a processing instruction. */
  name: string
  closing: boolean
  /** Offset of the `<`, and of what follows the `>`. */
  start: number
  end: number
  /** What stands between the name and the `>`, without a closing slash. */
  attributes: string
  /** Offset of `attributes`. */
  attributesStart: number
}

const NAME = /<(\/?)([a-z][a-z\d-]*)/iy
const STOP = /[>=]/g
const SPACE = /\s*/y

/** Elements whose content is text, however much of it looks like tags. */
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title'])

export function tagsOf(html: string): Tag[] {
  const out: Tag[] = []
  let at = html.indexOf('<')
  while (at !== -1) {
    NAME.lastIndex = at
    const match = NAME.exec(html)
    let next = at + 1
    if (match) {
      const attributesStart = NAME.lastIndex
      const end = endOfTag(html, attributesStart)
      if (end === -1) break // no `>` from here on, so no tag either
      const name = match[2]!.toLowerCase()
      const closing = match[1] === '/'
      const last = html[end - 2] === '/' && end - 2 >= attributesStart ? end - 2 : end - 1
      const attributes = html.slice(attributesStart, last)
      out.push({ name, closing, start: at, end, attributes, attributesStart })
      next = !closing && RAW_TEXT.has(name) ? endOfText(html, name, end) : end
    } else if (html[at + 1] === '!' || html[at + 1] === '?') {
      // A comment that is never closed runs to the end, as in a browser.
      const close = html.startsWith('<!--', at) ? '-->' : '>'
      const found = html.indexOf(close, at + 2)
      next = found === -1 ? html.length : found + close.length
      out.push({
        name: '',
        closing: false,
        start: at,
        end: next,
        attributes: '',
        attributesStart: next
      })
    }
    at = html.indexOf('<', next)
  }
  return out
}

/** The offset after the `>` that ends a tag, or -1 when there is none. */
function endOfTag(html: string, from: number): number {
  STOP.lastIndex = from
  for (let stop = STOP.exec(html); stop !== null; stop = STOP.exec(html)) {
    if (stop[0] === '>') return stop.index + 1
    SPACE.lastIndex = stop.index + 1
    SPACE.exec(html)
    const quote = html[SPACE.lastIndex]
    // Only here does a quote open a value: `<a title=it's>` has none.
    if (quote !== '"' && quote !== "'") continue
    const closed = html.indexOf(quote, SPACE.lastIndex + 1)
    // Never closed. The first `>` is where the author will have meant.
    if (closed === -1) break
    STOP.lastIndex = closed + 1
  }
  return html.indexOf('>', from) + 1 || -1
}

/** Where the closing tag of a raw text element starts, or the end. */
function endOfText(html: string, name: string, from: number): number {
  const close = new RegExp(`</${name}(?![a-z\\d-])`, 'gi')
  close.lastIndex = from
  return close.exec(html)?.index ?? html.length
}
