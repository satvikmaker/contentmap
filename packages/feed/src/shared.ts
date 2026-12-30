/** A `Date`, or an ISO 8601 string: `2026-01-02`, or a time with its offset. */
export type DateLike = Date | string

/**
 * The site's address, as the base its own links resolve against.
 *
 * Checked when the config loads, not in the hook: every link in every file
 * depends on it, and a config error arrives before anything is built.
 */
export function siteBase(url: string, what: string): URL {
  let base: URL | undefined
  try {
    base = new URL(url)
  } catch {
    // Reported below, with the ones that parse and are still no website.
  }
  if (base === undefined || !/^https?:$/.test(base.protocol)) {
    throw new Error(
      `${what}: \`url\` must be the full address of the site, such as "https://example.com", got ${JSON.stringify(url)}`
    )
  }
  // As a directory. Without the slash a site in a subpath, as GitHub Pages
  // has it, lost that path: "posts/a" from "https://me.github.io/blog" is
  // "https://me.github.io/posts/a".
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  base.search = ''
  base.hash = ''
  return base
}

/** A link as the outside world needs it: absolute, and encoded. */
export function absolute(url: string, base: URL | string, what: string): string {
  // A document without the field, where no type was in the way: `undefined` is
  // a URL to JavaScript, and `https://example.com/undefined` was in the file.
  if (typeof url !== 'string') throw new Error(`${what}: ${JSON.stringify(url)} is not a URL`)
  try {
    return new URL(url, base).href
  } catch {
    throw new Error(`${what}: ${JSON.stringify(url)} is not a URL`)
  }
}

/**
 * The address a file in `public/` or `static/` is served at.
 *
 * Undefined for a file anywhere else: where that ends up on the site is not
 * ours to guess, and a feed that names a wrong address for itself sends its
 * readers there.
 */
export function servedAt(out: string, base: URL): string | undefined {
  const inside = /(?:^|\/)(?:public|static)\/(.+)$/.exec(out.replaceAll('\\', '/'))?.[1]
  return inside === undefined ? undefined : new URL(inside, base).href
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i

/**
 * A date that means the same on every machine.
 *
 * `new Date('2026-01-02 09:00')` and `new Date('Jan 2, 2026')` are read in the
 * time zone of whoever runs the build, so a laptop and CI would write
 * different feeds. They are refused rather than guessed at.
 */
export function instant(value: DateLike, what: string): Date {
  if (typeof value === 'string' && !DATE_ONLY.test(value) && !DATE_TIME.test(value)) {
    throw new Error(
      `${what}: ${JSON.stringify(value)} is not a date every machine reads alike. ` +
        'Use "2026-01-02", a time with its offset such as "2026-01-02T09:00:00Z", or a Date.'
    )
  }
  const date = value instanceof Date ? value : new Date(value)
  // JavaScript reads February 30 as March 2.
  const [year, month, day] = typeof value === 'string' ? value.split(/[-T ]/, 3).map(Number) : []
  const overflows = day !== undefined && day > new Date(Date.UTC(year!, month!, 0)).getUTCDate()
  if (!(date instanceof Date) || Number.isNaN(date.getTime()) || overflows) {
    throw new Error(`${what}: ${String(value)} is not a valid date`)
  }
  return date
}

/** RFC 3339, without the milliseconds nobody wrote. */
export function iso(date: Date): string {
  return date.toISOString().replace('.000Z', 'Z')
}

// What XML 1.0 has no way to write, not even as a reference: control
// characters, half of a surrogate pair, and two code points that are none.
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|\p{Surrogate}/gu

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  // As a reference: a parser turns a bare CR into LF.
  '\r': '&#13;'
}

/**
 * Text as XML.
 *
 * One stray control character, pasted from a terminal or a PDF, and a reader
 * rejects the whole feed. So those go, and everything else is escaped. HTML
 * content too: escaped it is the same document as in CDATA, without the `]]>`
 * that would end one early.
 */
export function xml(text: string): string {
  return text.replace(NOT_XML, '').replace(/[&<>"\r]/g, ch => ESCAPES[ch]!)
}

/** `<name attrs>text</name>`, or `<name attrs/>` without a text. */
export function element(
  name: string,
  text: string | undefined,
  attributes: Record<string, string | undefined> = {}
): string {
  let open = name
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) open += ` ${key}="${xml(value)}"`
  }
  return text === undefined ? `<${open}/>` : `<${open}>${xml(text)}</${name}>`
}
