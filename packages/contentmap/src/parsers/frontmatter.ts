import { parseJSON5, parseTOML, parseYAML } from 'confbox'
import { normalizeParserError } from '../diagnostics/frame.ts'

export type FrontmatterFormat = 'yaml' | 'toml' | 'json'

export interface SplitResult {
  raw: string | null
  format: FrontmatterFormat
  body: string
  /**
   * 1-based line in the FILE where the frontmatter block begins.
   *
   * The YAML/TOML parser only ever sees the block, so its reported positions
   * are block-relative. Without this offset every frontmatter parse error
   * points a caret at the wrong line.
   */
  offset: number
}

/** A parse failure carrying a file-relative position. */
class FrontmatterError extends Error {
  override readonly name = 'FrontmatterError'
  readonly line: number | undefined
  readonly column: number | undefined
  readonly hint: string | undefined
  constructor(message: string, line?: number, column?: number, hint?: string) {
    super(message)
    this.line = line
    this.column = column
    this.hint = hint
  }
}

// The block is optional so that `---\n---` is an empty block, not two fences
// handed over as body.
const YAML_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/
const TOML_RE = /^\+\+\+[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?\+\+\+[ \t]*(?:\r?\n|$)/
const JSON_RE = /^;;;[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?;;;[ \t]*(?:\r?\n|$)/

/**
 * Split frontmatter from body. Measured at 0.2ms for 2,000 files — effectively
 * free, which is why this is hand-rolled rather than delegated.
 *
 * We do NOT use gray-matter: it pins js-yaml@3.15.1 (2018), whose YAML 1.1
 * defaults silently corrupt content. `zip: 01234` parses as octal 668 and
 * `time: 12:30` as sexagesimal 750. confbox's parseYAML is YAML 1.2, where both
 * stay strings.
 */
export function splitFrontmatter(source: string): SplitResult {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  const first = text.charCodeAt(0)

  // The opening delimiter occupies line 1, so the block starts on line 2.
  const OFFSET = 2
  if (first === 45 /* - */) {
    const m = YAML_RE.exec(text)
    if (m) return { raw: m[1] ?? '', format: 'yaml', body: text.slice(m[0].length), offset: OFFSET }
  } else if (first === 43 /* + */) {
    const m = TOML_RE.exec(text)
    if (m) return { raw: m[1] ?? '', format: 'toml', body: text.slice(m[0].length), offset: OFFSET }
  } else if (first === 59 /* ; */) {
    const m = JSON_RE.exec(text)
    if (m) return { raw: m[1] ?? '', format: 'json', body: text.slice(m[0].length), offset: OFFSET }
  }
  return { raw: null, format: 'yaml', body: text, offset: 1 }
}

/** An opening fence with a field on the line below, and any empty lines above. */
const MEANT_RE =
  /^((?:[ \t]*\r?\n)*)(---|\+\+\+|;;;)[ \t]*\r?\n[ \t{]*["']?[\w.-]+["']?[ \t]*(?::(?:["'\s]|$)|=)/

/**
 * Refuse a file whose fields would be taken for its text.
 *
 * Without the closing line, or with an empty line above the opening one, there
 * is no frontmatter: the fields were printed on the page, and `draft: true`
 * among them did not keep it from being published. A rule can begin a Markdown
 * file too, but a field right below one is hardly ever its next paragraph.
 */
export function assertNoStrayFrontmatter(body: string): void {
  const meant = MEANT_RE.exec(body)
  if (meant === null) return
  const [, above = '', fence] = meant
  const line = above.split('\n').length
  throw above === ''
    ? new FrontmatterError(
        `The frontmatter opened with "${fence}" is not closed`,
        line,
        1,
        `Add a line with only "${fence}" below the last field. If it is a rule and not frontmatter, put an empty line below it.`
      )
    : new FrontmatterError(
        'Frontmatter has to begin on the first line of the file',
        line,
        1,
        `Remove the empty ${line === 2 ? 'line' : 'lines'} above it.`
      )
}

export function parseFrontmatterBlock(
  raw: string,
  format: FrontmatterFormat,
  offset = 1
): Record<string, unknown> {
  if (raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed =
      format === 'toml' ? parseTOML(raw) : format === 'json' ? parseJSON5(raw) : parseYAML(raw)
  } catch (error) {
    // Translate the block-relative position the parser reports into a
    // file-relative one before it reaches the diagnostic layer.
    const { message, position } = normalizeParserError(error)
    throw new FrontmatterError(
      message,
      position ? position.line + offset - 1 : undefined,
      position?.column
    )
  }
  if (parsed === null || parsed === undefined) return {}
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FrontmatterError(`Frontmatter must be a mapping, got ${describe(parsed)}`, offset)
  }
  return parsed as Record<string, unknown>
}

function describe(v: unknown): string {
  if (Array.isArray(v)) return 'an array'
  return typeof v
}
