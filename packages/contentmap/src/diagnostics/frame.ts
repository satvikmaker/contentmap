/**
 * Source excerpts for diagnostics.
 *
 * Naming the file and field tells you where to look; showing the line tells you
 * what is wrong. Velite's `s.isodate()` on a bad date throws a bare
 * `RangeError: Invalid time value` with neither, which on a large corpus is a
 * needle in a haystack.
 */

export interface Position {
  line: number
  column?: number
}

const GUTTER = 2

/** Render up to `GUTTER` lines of context around `line`, with a caret. */
export function codeFrame(source: string, pos: Position, maxWidth = 100): string {
  const lines = source.split(/\r?\n/)
  const target = Math.max(1, Math.min(pos.line, lines.length))
  const from = Math.max(1, target - GUTTER)
  const to = Math.min(lines.length, target + GUTTER)
  const width = String(to).length

  const out: string[] = []
  for (let n = from; n <= to; n++) {
    const line = lines[n - 1] ?? ''
    if (n !== target || pos.column === undefined || pos.column <= 0) {
      const marker = n === target ? '>' : ' '
      out.push(`${marker} ${String(n).padStart(width)} | ${truncate(line, maxWidth)}`)
      continue
    }
    // Clamp to the line. A column mined from a transformed source (jiti
    // reports positions in its own compiled output) can exceed the original
    // line, and a caret floating far past the last character points at nothing
    // while implying the line runs on.
    const column = Math.min(pos.column - 1, line.length)
    // A minified JSON file is one line, and its first characters say nothing
    // about a mistake further on, so the part around the caret is shown.
    const cut = column < maxWidth - 1 ? 0 : column - Math.floor(maxWidth / 2)
    const text = truncate(cut === 0 ? line : `…${line.slice(cut + 1)}`, maxWidth)
    out.push(`> ${String(n).padStart(width)} | ${text}`)
    // A tab is kept, or the caret stops short of what the terminal shows.
    const caretPad = text.slice(0, column - cut).replace(/[^\t]/g, ' ')
    out.push(`  ${' '.repeat(width)} | ${caretPad}^`)
  }
  return out.join('\n')
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

const DELIMITER = /^(---|\+\+\+|;;;)\s*$/

/**
 * Find the line a top-level frontmatter key sits on.
 *
 * A validator reports the field path but knows nothing about the file, so this
 * is what turns `title: too long` into a caret on the offending line.
 *
 * The search is confined to the frontmatter block. Scanning the whole file
 * meant prose containing `title:` — a line in a code sample, say — attracted
 * the caret, pointing the reader at text that has nothing to do with the error.
 * A file with no frontmatter has no key to find.
 */
export function findKeyPosition(source: string, field: string): Position | undefined {
  const root = field.split(/[.[]/)[0]
  if (!root) return undefined

  const lines = source.split(/\r?\n/)
  const fence = DELIMITER.exec(lines[0] ?? '')?.[1]
  if (fence === undefined) return undefined

  // Only a line as far left as the block goes holds a key of the document.
  // The first `title:` of any depth was taken, so a wrong title was shown at
  // `seo.title` above it, or at a line of text in a block scalar.
  const pattern = new RegExp(
    `^(\\s*)(["']?)${escapeRegExp(root)}\\2\\s*${fence === '+++' ? '=' : ':'}`
  )
  let depth = Infinity
  let found: { line: number; indent: number } | undefined
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? ''
    // The closing delimiter ends the block; nothing past it is frontmatter.
    // In TOML, what follows a `[table]` belongs to the table.
    if (DELIMITER.test(line) || (fence === '+++' && /^\s*\[/.test(line))) break
    // Blank, a comment, or the braces around a block of JSON.
    if (/^\s*(?:[#{}].*)?$/.test(line)) continue
    const indent = line.search(/\S/)
    depth = Math.min(depth, indent)
    if (pattern.test(line) && indent < (found?.indent ?? Infinity)) found = { line: i + 1, indent }
  }
  return found?.indent === depth ? { line: found.line, column: depth + 1 } : undefined
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Pull a `(line:column)` or `line N, column M` out of a parser error, and strip
 * any code frame the parser embedded in its own message.
 *
 * js-yaml (which confbox vendors) appends a multi-line ASCII frame to
 * `.message`. Left alone it lands inside our tree with foreign indentation and
 * breaks the layout, and it makes `--json` messages multi-line.
 */
export function normalizeParserError(error: unknown): {
  message: string
  position: Position | undefined
} {
  const raw = error instanceof Error ? error.message : String(error)
  let position: Position | undefined

  // A parser that already resolved a file-relative position wins: only it
  // knows how far into the file its input started.
  const explicit = error as Record<string, unknown> | null
  // JSON5 calls them by longer names.
  const [line, column] = [
    explicit?.['line'] ?? explicit?.['lineNumber'],
    explicit?.['column'] ?? explicit?.['columnNumber']
  ]
  if (typeof line === 'number') {
    position = { line, ...(typeof column === 'number' ? { column } : {}) }
  }

  const mark = (error as { mark?: { line?: number; column?: number } } | null)?.mark
  if (!position && mark && typeof mark.line === 'number') {
    // js-yaml marks are zero-based.
    position = { line: mark.line + 1, column: (mark.column ?? 0) + 1 }
  }

  const firstLine = raw.split('\n')[0] ?? raw
  let message = firstLine

  const paren = /\((\d+):(\d+)\)\s*$/.exec(firstLine)
  if (paren) {
    position ??= { line: Number(paren[1]), column: Number(paren[2]) }
    message = firstLine.slice(0, paren.index).trim()
  } else if (position && firstLine.endsWith(` at ${position.line}:${position.column}`)) {
    // JSON5 says it in the message as well, counted from the start of the block.
    message = firstLine.slice(0, firstLine.lastIndexOf(' at '))
  } else {
    const worded = /\bline (\d+),? column (\d+)/i.exec(firstLine)
    if (worded) position ??= { line: Number(worded[1]), column: Number(worded[2]) }
  }

  return { message: message.trim() || raw.trim(), position }
}
