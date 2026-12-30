import type { AfterBuildContext, AfterBuildHook } from 'contentmap'
import {
  collect,
  optional,
  record,
  RESERVED,
  warnOnCorpus,
  warnOnReserved,
  type IndexOptions
} from './core.ts'

export interface OramaOptions extends IndexOptions {
  /**
   * Orama schema types for the indexed fields, for any the values get wrong.
   *
   * Orama needs a declared type per field and refuses a document whose value
   * does not match it. Without an entry here, a field's type is read from
   * its values: `'string'`, `'number'`, `'boolean'`, or an array of one of
   * them. A date is indexed as its ISO string, and values of more than one
   * type as text.
   */
  schema?: Record<string, string>
  /**
   * The language of the content, such as `'russian'` or `'german'`, by
   * Orama's name for it. Default `'english'`, which takes any letter English
   * does not have for the end of a word. The client gets it from the file.
   */
  language?: string
}

interface OramaModule {
  create(options: {
    schema: Record<string, unknown>
    language?: string
    sort: { unsortableProperties: string[] }
    components: {
      documentsStore: DocumentsStore
      index: SearchIndex
      getDocumentProperties(
        document: Record<string, unknown>,
        paths: readonly string[]
      ): Record<string, unknown>
    }
  }): unknown
  insertMultiple(db: unknown, documents: readonly Record<string, unknown>[]): unknown
  components: {
    documentsStore: { createDocumentsStore(): DocumentsStore }
    index: { createIndex(): SearchIndex }
  }
}
interface SearchIndex {
  save(index: unknown): { searchableProperties: string[] }
}
interface DocumentsStore {
  store(...args: unknown[]): unknown
}
interface PersistenceModule {
  persist(db: unknown, format: string): Promise<string> | string
}

/**
 * An Orama index, written as one JSON file.
 *
 * Orama keeps every document it indexes and hands it back on every hit, and
 * it keeps a sort copy of every string besides, so left to itself it ships
 * whatever it indexes. It is given a documents store that keeps only `store`
 * and the ids, and told not to sort by the rest: a field only in `fields` is
 * indexed as terms and goes no further. Restore it with:
 *
 * ```ts
 * import { restore } from '@orama/plugin-data-persistence'
 * const db = await restore('json', await fetch('/search.json').then(r => r.text()))
 * ```
 */
export function orama(options: OramaOptions): AfterBuildHook {
  return async (ctx: AfterBuildContext) => {
    warnOnCorpus(ctx, options, 'orama')
    warnOnReserved(ctx, options, 'orama')
    const { create, insertMultiple, components } = await optional<OramaModule>(
      '@orama/orama',
      'orama()'
    )
    const { persist } = await optional<PersistenceModule>(
      '@orama/plugin-data-persistence',
      'orama()'
    )

    const rows = collect(ctx, options)
    const records = rows.map(row => forOrama(record(row)))
    const declared: Record<string, unknown> = { id: 'string', collection: 'string' }
    for (const field of new Set([...options.fields, ...(options.store ?? [])])) {
      const type = options.schema?.[field] ?? typeOf(records, field)
      if (type !== undefined) declared[field] = type
      else if (options.fields.includes(field)) {
        ctx.logger.warn(
          `orama: \`${field}\` is not a string, number, boolean or a list of one, so it is not ` +
            'searchable. Give it a type in `schema`, or index the part of it you search.'
        )
      }
    }

    // What a hit carries. Everything else is searchable and nothing more.
    const kept = new Set(['id', 'collection', ...(options.store ?? [])])
    const asWritten = new Map(records.map(document => [String(document['id']), document]))
    const base = components.documentsStore.createDocumentsStore()
    const documentsStore: DocumentsStore = {
      ...base,
      // Orama indexes the document it was handed and keeps what reaches the
      // store. The document is the last argument.
      store: (...args) => {
        const document = args[args.length - 1] as Record<string, unknown>
        args[args.length - 1] = Object.fromEntries(
          Object.entries(asWritten.get(String(document['id'])) ?? document).filter(([key]) =>
            kept.has(key)
          )
        )
        return base.store(...args)
      }
    }

    // A search with no `properties` reads this list, and the client gets it
    // from the file. `id`, `collection` and what is only stored are declared
    // to be filtered and sorted by; searched, they matched the collection's
    // name in every document, or the folder in its path.
    const index = components.index.createIndex()
    const searched: SearchIndex = {
      ...index,
      save: data => {
        const saved = index.save(data)
        const searchableProperties = saved.searchableProperties.filter(
          field => options.fields.includes(field) && !RESERVED.includes(field)
        )
        return { ...saved, searchableProperties }
      }
    }

    // create() is synchronous in Orama 3 and returned a promise before it;
    // awaiting covers both without pinning a major.
    const db = await create({
      schema: declared,
      ...(options.language === undefined ? {} : { language: options.language }),
      sort: { unsortableProperties: Object.keys(declared).filter(field => !kept.has(field)) },
      components: {
        documentsStore,
        index: searched,
        // Orama splits `_meta.path` at the dot and looks for a `_meta` object.
        // A record is flat, with `_meta.path` as a key, so every dotted field
        // was missing and went unindexed. Read by name instead.
        getDocumentProperties: (document, paths) =>
          Object.fromEntries(
            paths.filter(path => document[path] !== undefined).map(path => [path, document[path]])
          )
      }
    })
    await insertMultiple(
      db,
      records.map(document => typed(document, declared))
    )

    await ctx.writeFile(options.out, await persist(db, 'json'))
    ctx.logger.info(`orama: indexed ${rows.length} document(s) to ${options.out}`)
  }
}

/**
 * The Orama type of a field, read from every value it has.
 *
 * Text when they differ: YAML reads `version: 2` as a number and
 * `version: 2.1.0` as a string, and two collections may well disagree.
 * Undefined when one is a value Orama has no scalar type for; the field is
 * then stored but not indexed.
 */
function typeOf(records: readonly Record<string, unknown>[], field: string): string | undefined {
  const types = new Set<string>()
  let list = false
  for (const document of records) {
    const value = document[field]
    if (value === undefined || value === null) continue
    list ||= Array.isArray(value)
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item === undefined || item === null) continue
      const type = scalar(item)
      if (type === undefined) return undefined
      types.add(type)
    }
  }
  const [only = 'string'] = types
  return (types.size > 1 ? 'string' : only) + (list ? '[]' : '')
}

/** A record with each value in the type its field was declared as. */
function typed(
  document: Record<string, unknown>,
  declared: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(document)) {
    const text = declared[key] === 'string' || declared[key] === 'string[]'
    const as = (item: unknown) => (text && scalar(item) !== undefined ? String(item) : item)
    if (Array.isArray(value))
      out[key] = value.filter(item => item !== null && item !== undefined).map(as)
    else out[key] = String(declared[key]).endsWith('[]') ? [as(value)] : as(value)
  }
  return out
}

function scalar(value: unknown): string | undefined {
  const type = typeof value
  return type === 'string' || type === 'number' || type === 'boolean' ? type : undefined
}

/**
 * A record as Orama will take it. It has no date type, so a date is indexed
 * and stored as its ISO string; and it refuses `null` for every type, so a
 * null field is left out, as an absent one is.
 */
function forOrama(document: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(document)) {
    if (value === null) continue
    out[key] = Array.isArray(value) ? value.map(iso) : iso(value)
  }
  return out
}

function iso(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value
}
