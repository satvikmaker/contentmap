import { collectionNameOf } from 'contentmap'
import type { AfterBuildContext, AnyDocument, CollectionRef } from 'contentmap'

/**
 * Fields whose value is the document itself.
 *
 * The same list contentmap keeps out of its own index, for the same reason: a
 * search index that stores these is a copy of the corpus, and shipping the
 * corpus to a browser is the thing this project exists to avoid.
 */
export const HEAVY: readonly string[] = ['content', 'html', 'mdx', 'body', 'raw']

export interface IndexOptions {
  /** Collections to index. Pass the definitions rather than their names. */
  collections: readonly CollectionRef[]
  /**
   * Fields whose text is searchable.
   *
   * Indexing a heavy field is fine, and usually the point — an inverted index
   * holds terms, not prose. *Storing* one is what ships the corpus, which is
   * why these are two options and not one.
   */
  fields: readonly string[]
  /** Fields carried into a result, to render it with. Keep this small. */
  store?: readonly string[]
  /** Where to write: a file for minisearch and orama, a directory for pagefind. */
  out: string
  /** Identity of a document. Defaults to `<collection>/<_meta.id>`. */
  id?: (document: AnyDocument, collection: string) => string
  /** Index only the documents this keeps. */
  filter?: (document: AnyDocument, collection: string) => boolean
}

export interface Row {
  id: string
  collection: string
  /** Only what was asked for: `fields`, `store`, and the id. */
  data: Record<string, unknown>
  /**
   * The whole document, for the options that take one — `url`, `filters`.
   * Never handed to an engine: `data` is what gets indexed and stored.
   */
  document: AnyDocument
}

/**
 * One row per document, projected to the fields the index actually needs.
 *
 * The projection is the guard. Handing whole documents to an engine that
 * stores what it is given — Orama keeps the document and returns it on every
 * hit — is how an index quietly becomes the corpus.
 */
export function collect(ctx: AfterBuildContext, options: IndexOptions): Row[] {
  const keep = [...new Set([...options.fields, ...(options.store ?? [])])]
  const rows: Row[] = []

  for (const ref of options.collections) {
    const name = collectionNameOf(ref)
    if (name === undefined) {
      throw new Error(
        'search: a collection could not be named. Pass the definition from your config, or its name as a string.'
      )
    }
    for (const document of ctx.documents(ref) as AnyDocument[]) {
      if (options.filter && !options.filter(document, name)) continue
      const data: Record<string, unknown> = {}
      for (const field of keep) {
        const value = read(document, field)
        if (value !== undefined) data[field] = value
      }
      rows.push({
        id: options.id?.(document, name) ?? `${name}/${document._meta.id}`,
        collection: name,
        data,
        document
      })
    }
  }
  warnOnMissing(ctx, keep, rows)
  return rows
}

/**
 * Say which fields no document has.
 *
 * A misspelt name indexes nothing, and an index without it looks like any
 * other: the first sign was a search that never found anything. Asked of all
 * the rows together, because one collection may well lack another's field.
 */
function warnOnMissing(
  ctx: AfterBuildContext,
  fields: readonly string[],
  rows: readonly Row[]
): void {
  if (rows.length === 0) return
  for (const field of fields) {
    if (RESERVED.includes(field) || rows.some(row => field in row.data)) continue
    ctx.logger.warn(
      `search: no document has a \`${field}\`, so nothing is indexed for it. ` +
        'Check the spelling, and that your transform returns it.'
    )
  }
}

/**
 * Say so when the index is about to become a copy of the content.
 *
 * A warning, not an error: a small corpus that genuinely wants its prose in
 * the payload is a legitimate choice and this is not the place to overrule it.
 * Silence is not legitimate, because the cost only shows up on someone's
 * phone.
 */
export function warnOnCorpus(ctx: AfterBuildContext, options: IndexOptions, what: string): void {
  const stored = (options.store ?? []).filter(field => HEAVY.includes(field))
  if (stored.length === 0) return
  ctx.logger.warn(
    `${what}: storing ${stored.join(', ')} puts the full text of every document in the index. ` +
      'Move it to `fields` to make it searchable without shipping it.'
  )
}

/**
 * The two keys an engine's record reserves for itself.
 *
 * `id` is `<collection>/<_meta.id>` unless the `id` option says otherwise,
 * and it is what makes a record unique across collections: a frontmatter
 * `id: 1` in two of them, spread over it, gave two records the same id and
 * the engine refused the index. So the engine's own values win, and a field
 * of the same name is said to be lost rather than silently missing from
 * every hit.
 */
export const RESERVED: readonly string[] = ['id', 'collection']

/** A record for an engine: the projected fields, then the keys it owns. */
export function record(row: Row): Record<string, unknown> {
  return { ...row.data, id: row.id, collection: row.collection }
}

export function warnOnReserved(ctx: AfterBuildContext, options: IndexOptions, what: string): void {
  const named = [...new Set([...options.fields, ...(options.store ?? [])])].filter(field =>
    RESERVED.includes(field)
  )
  for (const field of named) {
    ctx.logger.warn(
      `${what}: \`${field}\` is the index's own ${field === 'id' ? 'document id' : 'collection name'}, ` +
        `so your field of that name is not indexed or stored.` +
        (field === 'id' ? ' Pass the `id` option to make it the identity instead.' : '')
    )
  }
}

/**
 * Say which fields hold an object, for an engine that takes text only.
 *
 * It has no text of its own, so the field is left out. That is easy to miss:
 * an author resolved from another collection is an object, and searching for
 * the name just finds nothing.
 */
export function warnOnObjects(
  ctx: AfterBuildContext,
  fields: readonly string[],
  rows: readonly Row[],
  what: string
): void {
  for (const field of new Set(fields)) {
    if (RESERVED.includes(field)) continue
    const held = rows.some(({ document }) => {
      const value = read(document, field)
      return Array.isArray(value) ? value.some(isObject) : isObject(value)
    })
    if (!held) continue
    ctx.logger.warn(
      `${what}: \`${field}\` holds an object, which has no text of its own, so it is left out. ` +
        `Name the part you want, such as \`${field}.name\`, or return its text from your transform.`
    )
  }
}

/** Is this a value with parts, rather than text, a number or a date? */
export function isObject(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
  )
}

/** Dotted, so `_meta.path` works as a field name. */
export function read(document: AnyDocument, path: string): unknown {
  if (!path.includes('.')) return (document as Record<string, unknown>)[path]
  let value: unknown = document
  for (const key of path.split('.')) {
    if (value === null || typeof value !== 'object') return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

/** A missing optional peer should name itself, not surface as a bare resolver error. */
export async function optional<T>(name: string, what: string): Promise<T> {
  return (await import(/* @vite-ignore */ name).catch(() => {
    throw new Error(
      `${what} requires the \`${name}\` package. Install it alongside @contentmap/search.`
    )
  })) as T
}
