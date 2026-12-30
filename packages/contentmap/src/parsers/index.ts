import { parseJSON5, parseJSONC, parseTOML, parseYAML, type JSONCParseError } from 'confbox'
import type { Parser, ParsedFile } from '../types.ts'
import { assertNoStrayFrontmatter, parseFrontmatterBlock, splitFrontmatter } from './frontmatter.ts'

/** The fields and the body of a file, or an error for fields that would be lost. */
function readFrontmatter(content: string): { data: Record<string, unknown>; body: string } {
  const { raw, format, body, offset } = splitFrontmatter(content)
  if (raw !== null) return { data: parseFrontmatterBlock(raw, format, offset), body }
  assertNoStrayFrontmatter(body)
  return { data: {}, body }
}

/** Markdown-ish files: frontmatter plus a body. */
export const frontmatterParser: Parser = {
  name: 'frontmatter',
  extensions: ['.md', '.mdx', '.markdown'],
  hasBody: true,
  parse({ content }) {
    const { data, body } = readFrontmatter(content)
    return { data, body: body.trim() }
  }
}

/** Same detection, body discarded — for the let-the-bundler-compile-MDX path. */
export const frontmatterOnlyParser: Parser = {
  name: 'frontmatter-only',
  extensions: [],
  hasBody: false,
  parse({ content }) {
    return { data: readFrontmatter(content).data }
  }
}

const structured = (
  name: string,
  extensions: readonly string[],
  parse: (s: string) => unknown
): Parser => ({
  name,
  extensions,
  hasBody: false,
  parse({ content }) {
    const value: unknown = content.trim() === '' ? {} : parse(content)
    return toRecords(value, name)
  }
})

export const yamlParser: Parser = structured('yaml', ['.yaml', '.yml'], parseYAML)
export const jsonParser: Parser = structured('json', ['.json'], parseJSON5)
export const jsoncParser: Parser = structured('jsonc', ['.jsonc'], strictJsonc)
export const tomlParser: Parser = structured('toml', ['.toml'], parseTOML)

/** The mistakes a file has in practice, by the parser's number for them. */
const JSONC_ERRORS: Readonly<Record<number, string>> = {
  3: 'a property name in double quotes is expected',
  4: 'a value is expected',
  5: 'a colon is expected',
  6: 'a comma is expected',
  7: 'a closing brace is expected',
  8: 'a closing bracket is expected',
  9: 'nothing more is expected after the value',
  11: 'this comment is not closed',
  12: 'this string is not closed'
}

/**
 * The parser returns what it could make of a broken file, and says so only to
 * a caller that asks. A file cut off in the middle, or one with an unquoted
 * key, lost its fields without a word.
 */
function strictJsonc(content: string): unknown {
  const errors: JSONCParseError[] = []
  const value: unknown = parseJSONC(content, { errors, allowTrailingComma: true })
  const first = errors[0]
  if (first === undefined) return value
  const before = content.slice(0, first.offset).split('\n')
  throw Object.assign(
    new SyntaxError(`JSONC: ${JSONC_ERRORS[first.error] ?? 'invalid character'}`),
    {
      line: before.length,
      column: before.at(-1)!.length + 1
    }
  )
}

export const rawParser: Parser = {
  name: 'raw',
  extensions: [],
  hasBody: true,
  parse({ content }) {
    return { data: {}, body: content }
  }
}

/**
 * An array at the document root yields N records from one file — that is how a
 * single `tags.yaml` becomes many tag documents.
 */
function toRecords(value: unknown, parser: string): ParsedFile | ParsedFile[] {
  if (Array.isArray(value)) {
    return value.map((item, i) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        throw new TypeError(`${parser}: array item ${i} must be an object`)
      }
      return { data: item as Record<string, unknown> }
    })
  }
  if (value === null || typeof value !== 'object') {
    throw new TypeError(`${parser}: expected an object or array at the document root`)
  }
  return { data: value as Record<string, unknown> }
}

export const builtinParsers: readonly Parser[] = [
  frontmatterParser,
  yamlParser,
  jsonParser,
  jsoncParser,
  tomlParser
]

const BY_NAME: ReadonlyMap<string, Parser> = new Map(
  [
    frontmatterParser,
    frontmatterOnlyParser,
    yamlParser,
    jsonParser,
    jsoncParser,
    tomlParser,
    rawParser
  ].map(p => [p.name, p])
)

/**
 * Pick a parser for one file.
 *
 * Dispatch is per-file by extension, not fixed per collection. Content
 * Collections fixes one parser per collection, so a collection matching both
 * *.md and *.json feeds the JSON through gray-matter and fails validation.
 */
export function resolveParser(
  extension: string,
  override: string | Parser | undefined,
  userParsers: readonly Parser[]
): Parser | undefined {
  if (override !== undefined) {
    if (typeof override !== 'string') return override
    const named = userParsers.find(p => p.name === override) ?? BY_NAME.get(override)
    if (!named) throw new TypeError(`Unknown parser "${override}"`)
    return named
  }
  const ext = extension.toLowerCase()
  return (
    userParsers.find(p => p.extensions.some(e => dotted(e) === ext)) ??
    builtinParsers.find(p => p.extensions.includes(ext))
  )
}

/** `ipynb` and `.IPYNB` are both ways to write `.ipynb`, as in `assetExtensions`. */
function dotted(extension: string): string {
  const lower = extension.toLowerCase()
  // An empty one is for files that have no extension at all.
  return lower === '' || lower.startsWith('.') ? lower : `.${lower}`
}

/** The field a document's body is given to its schema in. */
export const BODY_FIELD = 'content'

/** Every name `parser` accepts, for checking a config before anything is read. */
export function parserNames(userParsers: readonly Parser[]): string[] {
  return [...new Set([...userParsers.map(p => p.name), ...BY_NAME.keys()])]
}
