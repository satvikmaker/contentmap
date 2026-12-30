import { fileURLToPath } from 'node:url'
import {
  CodeActionKind,
  CompletionItemKind,
  DiagnosticSeverity,
  InsertTextFormat,
  type CodeAction,
  type CompletionItem,
  type Diagnostic,
  type Hover,
  type Position
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { isMap, isScalar, parseDocument, visit } from 'yaml'
import { getLanguageService, type LanguageService } from 'yaml-language-server'
import { frontmatter, type Region } from './frontmatter.ts'
import type { Match, Projects, Severity } from './projects.ts'
import { documentSchema, type DocumentSchema } from './schema.ts'

/** What to show for each policy. The build stops at the first, so it is an error. */
const SEVERITY: Record<Severity, DiagnosticSeverity | undefined> = {
  fail: DiagnosticSeverity.Error,
  warn: DiagnosticSeverity.Warning,
  skip: DiagnosticSeverity.Warning,
  ignore: undefined
}

const SOURCE = 'contentmap'

interface Known extends DocumentSchema {
  match: Match
}

/**
 * Completion, hover and checks for the frontmatter of Markdown documents.
 *
 * The YAML itself is the work of yaml-language-server, which most editors use
 * for YAML files already. This finds the frontmatter, tells that service which
 * schema it has, and sorts what comes back by the policies of the build.
 */
export class Frontmatter {
  readonly #projects: Projects
  readonly #yaml: LanguageService

  constructor(projects: Projects) {
    this.#projects = projects
    this.#yaml = getLanguageService({
      schemaRequestService: async uri => {
        const match = JSON.parse(decodeURIComponent(uri.slice(SCHEME.length))) as Match
        return JSON.stringify((await documentSchema(match)).schema)
      },
      workspaceContext: { resolveRelativePath: path => path }
    })
    this.#yaml.configure({
      validate: true,
      hover: true,
      completion: true,
      hoverSchemaSource: false
    })
    // Asked anew each time, so a schema that a rebuild changed is used at once.
    this.#yaml.registerCustomSchemaProvider(async uri =>
      (await this.#matches(uri)).map(
        ({ match }) => SCHEME + encodeURIComponent(JSON.stringify(match))
      )
    )
  }

  /**
   * The collections a document belongs to. None for a file that is not on disk,
   * and not one whose schema cannot be read: the YAML service reports that as a
   * mistake in the document.
   */
  async #matches(uri: string): Promise<Known[]> {
    if (!uri.startsWith('file:')) return []
    const matches = await this.#projects.match(fileURLToPath(uri))
    const known = await Promise.all(
      matches.map(async match => {
        const read = await documentSchema(match).catch(() => undefined)
        return read ? [{ ...read, match }] : []
      })
    )
    return known.flat()
  }

  /**
   * A document for the YAML service, under a version it has not seen.
   *
   * It keeps what it parsed by address and version, for good. An editor counts
   * from 1 again when a file is opened again, so a file that was changed in
   * between, as by a checkout, kept the marks of the text it had before.
   *
   * A `$schema` in it, in a field or in a comment for another YAML tool, would
   * be used in place of the collection's, and be an error when it cannot be.
   * So the service sees another word, of the same length.
   */
  #fresh({ uri }: TextDocument, text: string): TextDocument {
    return TextDocument.create(uri, 'yaml', ++asked, text.replaceAll('$schema', NOT_SCHEMA))
  }

  async complete(document: TextDocument, position: Position): Promise<CompletionItem[]> {
    const matches = await this.#matches(document.uri)
    if (matches.length === 0) return []
    const region = frontmatter(document)
    if (region?.close === undefined && position.line === 0) {
      return this.#start(document, position, matches)
    }
    if (!region) return []
    if (!inside(region, position)) return []
    return await this.#completeIn(region.yaml, position)
  }

  /**
   * What the YAML service offers, made to fit the text around the cursor.
   *
   * It reads the document as it is, and a field half typed above another is
   * one name over two lines to YAML. It then offered fields that are there
   * already, without saying what to replace: `due-` became `due-due-date:` in
   * an editor that ends a word at the hyphen. So it is asked about the line
   * without the word, and the word is what gets replaced.
   */
  async #completeIn(yaml: TextDocument, position: Position): Promise<CompletionItem[]> {
    const { line, character } = position
    const start = yaml.offsetAt({ line, character: 0 })
    const text = yaml.getText()
    const end = start + /^[^\r\n]*/.exec(text.slice(start))![0].length
    const at = Math.min(start + character, end)
    const rest = text.slice(at, end)

    if (/(?:^|\s)#/.test(text.slice(start, at))) return []
    const word = rest.trim() === '' ? WORD.exec(text.slice(start, at))?.[1] : undefined
    if (word !== undefined) {
      const from = at - word.length
      if (insideText(text, from)) return []
      const without = text.slice(0, from) + text.slice(at)
      const range = { start: yaml.positionAt(from), end: yaml.positionAt(at) }
      let { items } = await this.#yaml.doComplete(this.#fresh(yaml, without), range.start, false)
      // It has nothing for a dash with nothing after it and more fields below.
      if (items.length === 0)
        ({ items } = await this.#yaml.doComplete(this.#fresh(yaml, text), position, false))
      return items.flatMap(item => {
        const newText = item.textEdit?.newText ?? item.insertText ?? item.label
        // A whole new entry, after a dash that is there already.
        return newText.startsWith('- ') ? [] : [{ ...item, textEdit: { range, newText } }]
      })
    }

    const { items } = await this.#yaml.doComplete(this.#fresh(yaml, text), position, false)
    return items.flatMap(item => {
      if (!item.textEdit || !('range' in item.textEdit)) return [item]
      const { range, newText } = item.textEdit
      const first = yaml.offsetAt(range.start)
      let last = Math.min(yaml.offsetAt(range.end), end)
      // Between two quotes, as an editor types them, only the first was in the
      // range: `kind: "|"` became `kind: post"`.
      const quote = text[first]
      if ((quote === '"' || quote === "'") && last === first + 1 && text[last] === quote) last++
      let replacement = newText
      if (/^[ \t]*:(?:\s|$)/.test(text.slice(last, end))) {
        // Another name for a field that has a value. All required fields at
        // once make no sense there, and the colon is there already.
        if (item.kind !== CompletionItemKind.Property) return []
        replacement = key(item.label)
      }
      const replaced = { start: range.start, end: yaml.positionAt(last) }
      return [{ ...item, textEdit: { range: replaced, newText: replacement } }]
    })
  }

  /**
   * On the first line of a file that has no frontmatter yet, all of it at
   * once: the fences, and every field the schema requires.
   */
  #start(document: TextDocument, position: Position, matches: readonly Known[]): CompletionItem[] {
    const typed = document.getText({ start: { line: 0, character: 0 }, end: position })
    if (!/^-{0,3}$/.test(typed)) return []
    const items: CompletionItem[] = []
    for (const { match, schema } of matches) {
      let stop = 0
      const required = Array.isArray(schema['required']) ? (schema['required'] as string[]) : []
      const fields = required.filter(field => field in (schema['properties'] as object))
      const lines = fields.map(field => `${key(field)}: $${++stop}`)
      items.push({
        label: `--- ${match.typeName}`,
        detail: `Frontmatter for "${match.collection}"`,
        kind: CompletionItemKind.Snippet,
        insertTextFormat: InsertTextFormat.Snippet,
        filterText: `---${match.typeName}`,
        textEdit: {
          range: { start: { line: 0, character: 0 }, end: position },
          newText: ['---', ...(lines.length > 0 ? lines : [`$${++stop}`]), '---', '', '$0'].join(
            '\n'
          )
        }
      })
    }
    return items
  }

  async hover(document: TextDocument, position: Position): Promise<Hover | null> {
    const region = frontmatter(document)
    if (!region || !inside(region, position)) return null
    if ((await this.#matches(document.uri)).length === 0) return null
    return await this.#yaml.doHover(this.#fresh(region.yaml, region.yaml.getText()), position)
  }

  async check(document: TextDocument): Promise<Diagnostic[]> {
    const region = frontmatter(document)
    // Half typed: every field still to come would be reported missing.
    if (region?.close === undefined) return []
    const matches = await this.#matches(document.uri)
    if (matches.length === 0) return []

    // The strictest of them, since the build applies each.
    const invalid = strictest(matches.map(({ match }) => SEVERITY[match.onValidationError]))
    // With only comments in it, the service finds no fields and misses none.
    const own = region.yaml.getText()
    const text = /^[ \t]*[^\s#]/m.test(own) ? own : ''
    const problems = await this.#yaml.doValidation(this.#fresh(region.yaml, text), false)
    const report = (list: readonly Diagnostic[], severity: DiagnosticSeverity): Diagnostic[] =>
      list.map(({ range, message }) => ({
        range,
        message: typeof message === 'string' ? message.replaceAll(NOT_SCHEMA, '$schema') : message,
        severity,
        source: SOURCE
      }))
    // YAML that does not parse fails the build under every policy. What the
    // schema makes of the half that was read is noise until that is fixed.
    const syntax = problems.filter(
      ({ source, severity, range }) =>
        !source?.startsWith('yaml-schema') &&
        // An anchor nothing refers to is a hint to that service and fine with
        // the build, which does refuse a reference to no anchor.
        (severity !== DiagnosticSeverity.Information ||
          text[region.yaml.offsetAt(range.start)] === '*')
    )
    if (syntax.length > 0) return report(syntax, DiagnosticSeverity.Error)
    const refused = problems.filter(({ source }) => source?.startsWith('yaml-schema'))
    const found =
      invalid === undefined
        ? []
        : report([...refused, ...(await this.#dates(region.yaml, refused))], invalid)
    return [...found, ...unknownFields(region, matches)]
  }

  /**
   * Unquoted dates where the schema wants text.
   *
   * The build reads `date: 2026-01-02` as a date, so `z.string()` refuses it.
   * The YAML service reads text and saw nothing wrong. It is asked again with
   * a list in the place of each date: what accepts any value, as a date field
   * does, accepts that too.
   */
  async #dates(yaml: TextDocument, refused: readonly Diagnostic[]): Promise<Diagnostic[]> {
    const text = yaml.getText()
    const dates = new Map<number, Diagnostic>()
    let other = text
    visit(parseDocument(text, { logLevel: 'silent' }), {
      Scalar: (place, { range, type, tag, source }) => {
        if (place === 'key' || type !== 'PLAIN' || tag || !range || !DATE.test(source ?? '')) return
        const [from, to] = range
        dates.set(from, {
          range: { start: yaml.positionAt(from), end: yaml.positionAt(to) },
          message: `YAML reads ${source} as a date, and the schema wants text. Put it in quotes.`
        })
        other = `${other.slice(0, from)}[${' '.repeat(to - from - 2)}]${other.slice(to)}`
      }
    })
    if (dates.size === 0) return []
    const starts = (problems: readonly Diagnostic[]): number[] =>
      problems.map(({ range }) => yaml.offsetAt(range.start))
    const problems = await this.#yaml.doValidation(this.#fresh(yaml, other), false)
    // What refuses text as well has been reported.
    for (const at of starts(refused)) dates.delete(at)
    return [...new Set(starts(problems))].flatMap(at => dates.get(at) ?? [])
  }

  /** Rename a misspelt field to the one it looks like. */
  fixes(uri: string, diagnostics: readonly Diagnostic[]): CodeAction[] {
    return diagnostics.flatMap(diagnostic => {
      const rename = (diagnostic.data as { rename?: string } | undefined)?.rename
      if (diagnostic.source !== SOURCE || rename === undefined) return []
      return [
        {
          title: `Change to "${rename}"`,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          isPreferred: true,
          edit: { changes: { [uri]: [{ range: diagnostic.range, newText: key(rename) }] } }
        }
      ]
    })
  }
}

/**
 * A field no schema declares, which the build drops with a warning, or refuses
 * when the schema is strict.
 *
 * JSON Schema has a way to forbid one, but a schema does not use it for what
 * the validator accepts and leaves out, so the build's own rule is applied.
 */
function unknownFields(region: Region, matches: readonly Known[]): Diagnostic[] {
  const severity = strictest(
    matches.map(
      ({ match, strict }) => SEVERITY[strict ? match.onValidationError : match.onUnknownField]
    )
  )
  const refused = matches.some(({ strict }) => strict)
  if (severity === undefined) return []
  const declared = new Set(matches.flatMap(({ fields }) => fields))
  const { contents } = parseDocument(region.yaml.getText(), { logLevel: 'silent' })
  if (!isMap(contents)) return []
  return contents.items.flatMap(({ key }) => {
    if (!isScalar(key) || !key.range) return []
    const name = String(key.value)
    // The body is the build's own field, and `<<` is YAML's.
    if (declared.has(name) || name === 'content' || name === '<<') return []
    const guess = nearest(name, declared)
    return [
      {
        range: {
          start: region.yaml.positionAt(key.range[0]),
          end: region.yaml.positionAt(key.range[1])
        },
        severity,
        source: SOURCE,
        message:
          `"${name}" is not in the schema${refused ? '' : ' and is discarded'}.` +
          (guess ? ` Did you mean "${guess}"?` : ''),
        ...(guess ? { data: { rename: guess } } : {})
      }
    ]
  })
}

/**
 * The same, for an editor that did not say it knows snippets, such as Emacs
 * without yasnippet. It would write `title: $1` into the file.
 */
export function withoutSnippets(items: readonly CompletionItem[]): CompletionItem[] {
  const plain = (text: string): string =>
    text.replace(
      /\\([$}\\])|\$(?:\d+|\{\d+(?::([^}]*))?\})/g,
      (_, escaped, value) => escaped ?? value ?? ''
    )
  return items.map(item => {
    if (item.insertTextFormat !== InsertTextFormat.Snippet) return item
    return {
      ...item,
      insertTextFormat: InsertTextFormat.PlainText,
      ...(item.insertText === undefined ? {} : { insertText: plain(item.insertText) }),
      ...(item.textEdit
        ? { textEdit: { ...item.textEdit, newText: plain(item.textEdit.newText) } }
        : {})
    }
  })
}

/** A field or a value in a list, up to where it has been typed. */
const WORD = /^[ \t]*(?:-[ \t]+)*([^\s:#'"[\]{},&*!|>-][^:#'"[\]{},]*)$/

/** In a text that began on a line above, where a word is a word and no field. */
function insideText(yaml: string, offset: number): boolean {
  let found = false
  visit(parseDocument(yaml, { logLevel: 'silent' }), {
    Scalar: (place, { range, type }) => {
      if (!range || offset <= range[0] || offset > range[1]) return undefined
      // Two half typed fields, one above the other, are one key to YAML.
      found = type !== 'PLAIN' || (place !== 'key' && place !== null)
      return visit.BREAK
    }
  })
  return found
}

/** What the build's YAML parser makes a date of. */
const DATE =
  /^\d{4}-(?:\d\d-\d\d|\d\d?-\d\d?(?:[Tt]|[ \t]+)\d\d?:\d\d:\d\d(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d\d?(?::\d\d)?))?)$/

const NOT_SCHEMA = '\uff04schema'

/** Counted for the whole process, as the YAML service keeps one store for it. */
let asked = 0

/** Not a real address: it carries which schema is meant to the function above. */
const SCHEME = 'contentmap-schema:'

/** On a line between the fences. The fences themselves are not part of it. */
function inside(region: Region, position: Position): boolean {
  if (position.line === 0) return false
  if (region.close !== undefined) return position.line < region.close
  return position.line < region.yaml.lineCount
}

/** A field name as YAML writes it: quoted when it would mean something else. */
function key(name: string): string {
  return /^[\p{L}_][\p{L}\p{N}_-]*$/u.test(name) ? name : JSON.stringify(name)
}

function strictest(
  severities: readonly (DiagnosticSeverity | undefined)[]
): DiagnosticSeverity | undefined {
  const shown = severities.filter(severity => severity !== undefined)
  return shown.length === 0 ? undefined : (Math.min(...shown) as DiagnosticSeverity)
}

/** The field a misspelt one most likely was, by the build's own rule: two letters off. */
function nearest(name: string, fields: Iterable<string>): string | undefined {
  let best: string | undefined
  let least = 3
  for (const field of fields) {
    const distance = edits(name, field)
    if (distance < least) [best, least] = [field, distance]
  }
  return best
}

/** How many letters to add, remove or change to turn one word into the other. */
function edits(a: string, b: string): number {
  let last = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      const change = last[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)
      row.push(Math.min(last[j]! + 1, row[j - 1]! + 1, change))
    }
    last = row
  }
  return last[b.length]!
}
