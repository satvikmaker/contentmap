import { readdir, rm } from 'node:fs/promises'
import { join, posix, resolve } from 'node:path'
import type { AfterBuildContext, AfterBuildHook, AnyDocument } from 'contentmap'
import { collect, optional, read, warnOnObjects, type IndexOptions, type Row } from './core.ts'

export interface PagefindOptions extends IndexOptions {
  /** The URL a hit points at. Defaults to `/<_meta.path>`. */
  url?: (document: AnyDocument, collection: string) => string
  /** ISO 639-1. Pagefind requires one and picks its stemmer from it. */
  language?: string
  /**
   * Facets, as Pagefind filters, read from the document. Each value becomes
   * an array of strings. A field does not have to be in `fields` or `store`
   * to be a filter.
   */
  filters?: readonly string[]
}

interface PagefindModule {
  createIndex(): Promise<{ index: PagefindIndex; errors?: string[] }>
  close(): Promise<void>
}
interface PagefindIndex {
  addCustomRecord(record: {
    url: string
    content: string
    language: string
    meta?: Record<string, string>
    filters?: Record<string, string[]>
  }): Promise<{ errors?: string[] }>
  getFiles(): Promise<{ files: { path: string; content: Uint8Array }[]; errors?: string[] }>
}

/**
 * A Pagefind bundle, written into a directory.
 *
 * Pagefind is the option that scales: it chunks its index and a browser fetches
 * only the chunks a query touches, so the corpus never arrives in one payload
 * whatever is in it.
 *
 * The files are taken with `getFiles()` and written through `ctx.writeFile`
 * rather than letting Pagefind's own `writeFiles()` put them on disk. Writing
 * them itself would go around the byte-compare, around the atomic write, and —
 * the one that bites — around the watcher, which would see a directory full of
 * new files and start the build that produced them all over again.
 */
export function pagefind(options: PagefindOptions): AfterBuildHook {
  return async (ctx: AfterBuildContext) => {
    const pf = await optional<PagefindModule>('pagefind', 'pagefind()')
    const rows = collect(ctx, options)
    const { fields, store = [], filters = [] } = options
    warnOnObjects(ctx, [...fields, ...store, ...filters], rows, 'pagefind')
    const language = options.language ?? 'en'

    const { index, errors: opened } = await pf.createIndex()
    report(ctx, opened, 'createIndex')
    try {
      // Pagefind keeps one page per URL: a second record with the same URL
      // replaces the first, says nothing, and the page count drops. The
      // default URL makes that easy to hit, since `_meta.path` is only unique
      // within a collection, so `posts/hello` and `docs/hello` are both
      // `/hello`. The first one is indexed and the others are named.
      const owners = new Map<string, string>()
      const shadowed: string[] = []
      for (const row of rows) {
        const url = options.url?.(row.document, row.collection) ?? pageUrl(row.document._meta.path)
        const owner = owners.get(url)
        if (owner !== undefined) {
          shadowed.push(`${row.id} (${url}, as ${owner})`)
          continue
        }
        owners.set(url, row.id)
        const { errors } = await index.addCustomRecord({
          url,
          // Pagefind takes one string; the searchable fields are joined in the
          // order they were declared.
          content: options.fields
            .map(field => text(row.data[field]))
            .filter(Boolean)
            .join('\n\n'),
          language,
          meta: strings(row, options.store ?? []),
          ...(options.filters?.length ? { filters: facets(row, options.filters) } : {})
        })
        report(ctx, errors, `addCustomRecord ${row.id}`)
      }

      if (shadowed.length > 0) {
        const shown = shadowed.slice(0, 5).join(', ')
        const more = shadowed.length > 5 ? `, and ${shadowed.length - 5} more` : ''
        ctx.logger.warn(
          `pagefind: ${shadowed.length} document(s) link to a URL an earlier one already has, ` +
            `and Pagefind keeps one page per URL, so they are not indexed: ${shown}${more}. ` +
            'Pass `url` to give every document its own, for example one that includes the collection.'
        )
      }

      const { files, errors } = await index.getFiles()
      report(ctx, errors, 'getFiles')
      for (const file of files) {
        await ctx.writeFile(posix.join(options.out, file.path), file.content)
      }
      // After the new ones are in place, and never when Pagefind gave none.
      if (files.length > 0) {
        await removeStale(resolve(ctx.root, options.out), new Set(files.map(file => file.path)))
      }
      ctx.logger.info(
        `pagefind: indexed ${owners.size} document(s) into ${files.length} file(s) under ${options.out}`
      )
    } finally {
      // Always: the binary is a child process, and in watch mode a leaked one
      // per rebuild adds up fast.
      await pf.close()
    }
  }
}

/**
 * Delete the files of an earlier bundle that this one does not have.
 *
 * Pagefind names a file by its content, and a page's fragment holds its whole
 * text. Nothing links to the old one of a page that was edited, deleted or
 * made a draft, but `out` is a public directory, so it would be deployed with
 * the rest. Only names Pagefind makes, where it puts them: the directory may
 * hold files of someone else's.
 */
async function removeStale(out: string, bundle: ReadonlySet<string>): Promise<void> {
  const current = new Set([...bundle].map(path => path.replaceAll('\\', '/')))
  for (const folder of ['', 'fragment', 'index', 'filter']) {
    const names = await readdir(join(out, folder)).catch(() => [])
    for (const name of names) {
      if (!/\.pf_(fragment|index|filter|meta)$/.test(name)) continue
      if (current.has(posix.join(folder, name))) continue
      await rm(join(out, folder, name), { force: true })
    }
  }
}

/** `/<path>`, where a `#` in a file name is not the start of a fragment. */
function pageUrl(path: string): string {
  return `/${path.replace(/[%#?]/g, encodeURIComponent)}`
}

/** Pagefind metadata is strictly flat strings; `warnOnObjects` names what is not one. */
function strings(row: Row, fields: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const field of fields) {
    const value = row.data[field]
    const as = text(value)
    if (as !== '') out[field] = as
  }
  return out
}

/** Filters are strictly flat arrays of strings. */
function facets(row: Row, fields: readonly string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const field of fields) {
    const value = read(row.document, field)
    if (value === undefined || value === null) continue
    const list = (Array.isArray(value) ? value : [value]).map(text).filter(Boolean)
    if (list.length > 0) out[field] = list
  }
  return out
}

/**
 * A scalar as Pagefind wants it.
 *
 * Its metadata is strictly flat strings, and frontmatter is full of numbers and
 * dates. Handed one as it is, Pagefind does not warn or skip the record — the
 * service throws, `invalid type: integer 3, expected a string`, and the build
 * fails on a message that names neither the document nor the field. A Date
 * becomes its ISO form, so it still sorts.
 */
function text(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(', ')
  return ''
}

function report(ctx: AfterBuildContext, errors: string[] | undefined, where: string): void {
  for (const error of errors ?? []) ctx.logger.warn(`pagefind ${where}: ${error}`)
}
