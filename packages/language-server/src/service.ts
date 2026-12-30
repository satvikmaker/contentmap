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
import type { TextDocument } from 'vscode-languageserver-textdocument'
import { isMap, isScalar, parseDocument } from 'yaml'
import { getLanguageService, type LanguageService } from 'yaml-language-server'
import { frontmatter, type Region } from './frontmatter.ts'
import type { Match, Projects, Severity } from './projects.ts'
import { documentSchema, type Json } from './schema.ts'

/** What to show for each policy. The build stops at the first, so it is an error. */
const SEVERITY: Record<Severity, DiagnosticSeverity | undefined> = {
  fail: DiagnosticSeverity.Error,
  warn: DiagnosticSeverity.Warning,
  skip: DiagnosticSeverity.Warning,
  ignore: undefined
}

const SOURCE = 'contentmap'

interface Known {
  match: Match
  schema: Json
  fields: string[]
}

/**
 * Completion, hover and checks for the frontmatter of Markdown documents.
 *
 * The YAML itself is the work of yaml-language-server, which most editors use
 * for YAML files already. This finds the frontmatter, tells that service which
 * schema it has, and words what comes back as the build does.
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

  async complete(document: TextDocument, position: Position): Promise<CompletionItem[]> {
    const matches = await this.#matches(document.uri)
    if (matches.length === 0) return []
    const region = frontmatter(document)
    if (region?.close === undefined && position.line === 0) {
      return this.#start(document, position, matches)
    }
    if (!region) return []
    if (!inside(region, position)) return []
    return (await this.#yaml.doComplete(region.yaml, position, false)).items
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
    return await this.#yaml.doHover(region.yaml, position)
  }

  async check(document: TextDocument): Promise<Diagnostic[]> {
    const region = frontmatter(document)
    // Half typed: every field still to come would be reported missing.
    if (region?.close === undefined) return []
    const matches = await this.#matches(document.uri)
    if (matches.length === 0) return []

    // The strictest of them, since the build applies each.
    const invalid = strictest(matches.map(({ match }) => SEVERITY[match.onValidationError]))
    const problems = await this.#yaml.doValidation(region.yaml, false)
    const report = (list: readonly Diagnostic[], severity: DiagnosticSeverity): Diagnostic[] =>
      list.map(({ range, message }) => ({ range, message, severity, source: SOURCE }))
    // YAML that does not parse fails the build under every policy. What the
    // schema makes of the half that was read is noise until that is fixed.
    const syntax = problems.filter(problem => !problem.source?.startsWith('yaml-schema'))
    if (syntax.length > 0) return report(syntax, DiagnosticSeverity.Error)
    const found = invalid === undefined ? [] : report(problems, invalid)
    return [...found, ...unknownFields(region, matches)]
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
 * A field no schema declares, which the build drops with a warning.
 *
 * JSON Schema has a way to forbid one, but a schema does not use it for what
 * the validator accepts and leaves out, so the build's own rule is applied.
 */
function unknownFields(region: Region, matches: readonly Known[]): Diagnostic[] {
  const severity = strictest(matches.map(({ match }) => SEVERITY[match.onUnknownField]))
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
          `"${name}" is not in the schema and is discarded.` +
          (guess ? ` Did you mean "${guess}"?` : ''),
        ...(guess ? { data: { rename: guess } } : {})
      }
    ]
  })
}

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
