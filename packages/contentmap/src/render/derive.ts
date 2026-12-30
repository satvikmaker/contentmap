import type { Heading, ReadingTime, ReadingTimeOptions, TocEntry, TocOptions } from '../types.ts'
import { tagsOf, type Tag } from './html.ts'

/**
 * Derivations computed from rendered HTML.
 *
 * Working from HTML rather than a renderer-specific AST is what lets a minimal
 * renderer be a single `toHtml` function: plain text, headings and everything
 * built on them fall out for free, identically across engines.
 */

const ID_ATTR = /(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i
const HEADING = /^h[1-6]$/

/** Elements that end a run of text, so what follows is not glued to it. */
const BLOCK =
  /^(?:p|div|h[1-6]|li|tr|td|th|dt|dd|blockquote|pre|section|article|figure|figcaption)$/

/** Characters 160 to 255, in order, by the names HTML gives them. */
const LATIN_1 =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr ' +
  'deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ' +
  'ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml ' +
  'eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'

const ENTITIES = new Map<string, string>([
  ...LATIN_1.split(' ').map((name, i): [string, string] => [name, String.fromCharCode(160 + i)]),
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
  ['hellip', '\u2026'],
  ['mdash', '\u2014'],
  ['ndash', '\u2013'],
  ['lsquo', '\u2018'],
  ['rsquo', '\u2019'],
  ['sbquo', '\u201a'],
  ['ldquo', '\u201c'],
  ['rdquo', '\u201d'],
  ['bdquo', '\u201e'],
  ['lsaquo', '\u2039'],
  ['rsaquo', '\u203a'],
  ['bull', '\u2022'],
  ['trade', '\u2122'],
  ['euro', '\u20ac'],
  ['larr', '\u2190'],
  ['uarr', '\u2191'],
  ['rarr', '\u2192'],
  ['darr', '\u2193']
])

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z\d]*);/gi, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
      // What a browser shows for a number that is no character.
      // `String.fromCodePoint` throws for one past the end of Unicode.
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd'
      return String.fromCodePoint(code)
    }
    // As written first: `&Eacute;` and `&eacute;` are different letters.
    return ENTITIES.get(body) ?? ENTITIES.get(body.toLowerCase()) ?? whole
  })
}

/** Strip markup, collapse whitespace. Block tags become spaces, not joins. */
export function htmlToPlain(html: string): string {
  let text = ''
  let from = 0
  let hidden = false
  for (const tag of tagsOf(html)) {
    if (!hidden) text += html.slice(from, tag.start)
    from = tag.end
    // What a script or a style holds is not content.
    hidden = !tag.closing && (tag.name === 'script' || tag.name === 'style')
    if (hidden || tag.name === 'br' || (tag.closing && BLOCK.test(tag.name))) text += ' '
  }
  if (!hidden) text += html.slice(from)
  return decodeEntities(text).replace(/\s+/g, ' ').trim()
}

/** Extract headings, preferring an `id` the renderer already emitted. */
export function htmlToHeadings(html: string): Heading[] {
  const found: { depth: number; text: string; id: string | undefined }[] = []
  let open: Tag | undefined
  for (const tag of tagsOf(html)) {
    if (!HEADING.test(tag.name)) continue
    // The next heading ends one that was never closed, as in a browser.
    if (open) {
      const text = htmlToPlain(html.slice(open.end, tag.start))
      const id = ID_ATTR.exec(open.attributes)
      const explicit = id?.[1] ?? id?.[2] ?? id?.[3]
      if (text !== '') {
        found.push({
          depth: Number(open.name[1]),
          text,
          id: explicit === undefined ? undefined : decodeEntities(explicit)
        })
      }
    }
    open = tag.closing ? undefined : tag
  }
  // Those the page has come first, wherever they are: one made up here must
  // not lead to a heading that was given that id.
  const seen = new Map<string, number>()
  for (const { id } of found) if (id !== undefined) seen.set(id, 0)
  return found.map(({ depth, text, id }) => ({ depth, text, id: id ?? uniqueSlug(text, seen) }))
}

/**
 * GitHub-compatible slug.
 *
 * Matches `github-slugger` for the cases that matter, without the dependency:
 * lowercase, strip punctuation, spaces to hyphens, numeric suffix on collision.
 */
export function slugify(text: string): string {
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

function uniqueSlug(text: string, seen: Map<string, number>): string {
  const base = slugify(text) || 'section'
  let slug = base
  // Until it is free: headings `A`, `A` and `A 1` would otherwise give `a-1`
  // to the second and the third.
  while (seen.has(slug)) {
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    slug = `${base}-${count}`
  }
  seen.set(slug, 0)
  return slug
}

/** Nest a flat heading list into a tree, filtered by depth. */
export function buildToc(headings: readonly Heading[], options: TocOptions = {}): TocEntry[] {
  const min = options.minDepth ?? 2
  const max = options.maxDepth ?? 3
  const root: TocEntry[] = []
  const stack: TocEntry[] = []

  for (const heading of headings) {
    if (heading.depth < min || heading.depth > max) continue
    const entry: TocEntry = {
      depth: heading.depth,
      text: heading.text,
      id: heading.id,
      children: []
    }
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= entry.depth) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent) parent.children.push(entry)
    else root.push(entry)
    stack.push(entry)
  }
  return root
}

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\uac00-\ud7af]/gu
const WORD = /[\p{L}\p{N}]+(?:['\u2019][\p{L}]+)*/gu

/**
 * Reading time.
 *
 * CJK has no spaces, so word-splitting undercounts it badly; characters are
 * counted individually and weighted instead. 265 wpm is the constant Gatsby
 * popularised and every tool in this space now uses.
 */
export function readingTimeOf(plain: string, options: ReadingTimeOptions = {}): ReadingTime {
  const wpm = options.wpm ?? 265
  const cjk = plain.match(CJK)?.length ?? 0
  const latin = plain.replace(CJK, ' ').match(WORD)?.length ?? 0
  const words = latin + Math.round(cjk * 0.56)
  return {
    minutes: Math.max(1, Math.ceil(words / wpm)),
    words,
    characters: plain.length
  }
}

export const DEFAULT_EXCERPT_SEPARATOR = '<!--more-->'

/**
 * Truncate plain text on a word boundary.
 *
 * Velite slices the raw string at a byte offset, so it routinely ends mid-word.
 * Input must already be plain text — honouring an explicit cut marker needs the
 * renderer and is handled by the transform context.
 */
export function excerptOf(plain: string, options: { length?: number } = {}): string {
  const length = options.length ?? 260
  if (plain.length <= length) return plain

  const window = plain.slice(0, length + 1)
  const lastSpace = window.lastIndexOf(' ')
  let cut = lastSpace > length * 0.6 ? lastSpace : length
  // Not through the middle of an emoji, which leaves half a character that no
  // font can show and that breaks strict UTF-8 encoders.
  if (/[\ud800-\udbff]/.test(plain.charAt(cut - 1))) cut -= 1
  return `${plain.slice(0, cut).replace(/[\s,;:.\u2013\u2014-]+$/, '')}\u2026`
}
