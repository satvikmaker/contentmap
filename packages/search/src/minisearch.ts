import type { AfterBuildContext, AfterBuildHook } from 'contentmap'
import {
  collect,
  isObject,
  optional,
  record,
  warnOnCorpus,
  warnOnObjects,
  warnOnReserved,
  type IndexOptions
} from './core.ts'

export interface MiniSearchOptions extends IndexOptions {
  /**
   * MiniSearch's `searchOptions`: what every `search()` on the client does
   * unless told otherwise — `prefix`, `fuzzy`, `boost`, `combineWith`.
   * Shipped with the index.
   */
  searchOptions?: Record<string, unknown>
  /**
   * Any other MiniSearch constructor option — `tokenize`, `processTerm`,
   * `autoSuggestOptions` — minus `fields`, `storeFields` and `idField`, which
   * this sets. Shipped with the index, except functions: see the README.
   */
  options?: Record<string, unknown>
}

interface MiniSearchModule {
  default: new (options: Record<string, unknown>) => {
    addAll(documents: readonly Record<string, unknown>[]): void
  }
}

/**
 * Keys only the MiniSearch constructor takes.
 *
 * `searchOptions` used to be spread into the constructor options, so it took
 * these and ignored real search options; nesting `searchOptions` inside it was
 * the only way to set one. A `searchOptions` holding any of these is still
 * read that way, with a warning, so the workaround keeps working.
 */
const CONSTRUCTOR_ONLY = [
  'searchOptions',
  'autoSuggestOptions',
  'extractField',
  'stringifyField',
  'logger',
  'autoVacuum',
  'idField',
  'storeFields'
]

/**
 * Keys that are both a search option and a constructor option.
 *
 * `searchOptions` went to the constructor before `options` existed, so a
 * `tokenize` or `processTerm` in it decided what was indexed. As a search
 * option alone it would do nothing: nothing searches at build time, and a
 * function does not ship with the index. So it still builds the index, as
 * MiniSearch's own default for searching does, unless `options` sets one.
 */
const INDEXING = ['tokenize', 'processTerm'] as const

/**
 * A MiniSearch index, written as one JSON file.
 *
 * The file holds `{ options, index }` rather than the bare index, because
 * `MiniSearch.loadJSON` has to be given the same options the index was built
 * with and will misbehave quietly if they drift. Shipping them together is the
 * only way a client cannot get that wrong:
 *
 * ```ts
 * const { options, index } = await fetch('/search.json').then(r => r.json())
 * const search = MiniSearch.loadJSON(JSON.stringify(index), options)
 * ```
 */
export function miniSearch(options: MiniSearchOptions): AfterBuildHook {
  return async (ctx: AfterBuildContext) => {
    warnOnCorpus(ctx, options, 'minisearch')
    warnOnReserved(ctx, options, 'minisearch')
    const { default: MiniSearch } = await optional<MiniSearchModule>('minisearch', 'minisearch()')

    const rows = collect(ctx, options)
    warnOnObjects(ctx, options.fields, rows, 'minisearch')
    const stored = [...new Set(['collection', ...(options.store ?? [])])]

    const legacy = Object.keys(options.searchOptions ?? {}).some(key =>
      CONSTRUCTOR_ONLY.includes(key)
    )
    if (legacy) {
      ctx.logger.warn(
        'minisearch: `searchOptions` now means MiniSearch’s own searchOptions, the defaults for ' +
          'every search. These look like constructor options, so they are read as before; move ' +
          'them to `options`.'
      )
    }
    const given = legacy ? { ...options.options, ...options.searchOptions } : options.options
    const search = legacy ? undefined : options.searchOptions
    const indexing = INDEXING.filter(
      key => search?.[key] !== undefined && options.options?.[key] === undefined
    )
    if (indexing.length > 0) {
      ctx.logger.warn(
        `minisearch: ${indexing.map(key => `searchOptions.${key}`).join(' and ')} also builds ` +
          'the index, as it did when `searchOptions` went to the constructor. Move it to ' +
          '`options`, where it does both.'
      )
    }
    // `id` is ours, so it is never one of the user's fields.
    const built = {
      ...given,
      ...Object.fromEntries(indexing.map(key => [key, search?.[key]])),
      ...(search
        ? {
            searchOptions: {
              ...(given?.searchOptions as Record<string, unknown> | undefined),
              ...search
            }
          }
        : {}),
      fields: [...options.fields],
      storeFields: stored,
      idField: 'id'
    }

    const dropped = functions(built)
    if (dropped.length > 0) {
      ctx.logger.warn(
        `minisearch: ${dropped.join(', ')} ${dropped.length === 1 ? 'is a function' : 'are functions'}, ` +
          'which JSON cannot carry, so the options shipped with the index leave ' +
          `${dropped.length === 1 ? 'it' : 'them'} out. Pass the same to MiniSearch.loadJSON on ` +
          'the client, or it searches differently from how the index was built.'
      )
    }

    // Only for building, so it is not one of the options shipped: a client
    // that loads the index never turns a field into text.
    const index = new MiniSearch({ stringifyField: searchable, ...built })
    index.addAll(rows.map(record))

    await ctx.writeFile(
      options.out,
      // The index is stringified by MiniSearch's own toJSON, then embedded as
      // a value so the options travel with it.
      `{"options":${JSON.stringify(built)},"index":${JSON.stringify(index)}}`
    )
    ctx.logger.info(`minisearch: indexed ${rows.length} document(s) to ${options.out}`)
  }
}

/**
 * A field as the text MiniSearch splits into words.
 *
 * Its own way is `toString()`, which for a Date is the build machine's local
 * time. A date with no time of day is midnight UTC, so it was indexed as the
 * day before in New York, and differently on a laptop and in CI. For an
 * object it is `[object Object]`, and "object" found every document with one.
 */
function searchable(value: unknown): string {
  if (value instanceof Date) return value.toUTCString()
  if (Array.isArray(value)) return value.map(item => searchable(item ?? '')).join(',')
  return isObject(value) ? '' : String(value)
}

/** Dotted paths of every function in the options, which JSON drops. */
function functions(value: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = []
  for (const [key, inner] of Object.entries(value)) {
    if (typeof inner === 'function') out.push(`${prefix}${key}`)
    else if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      out.push(...functions(inner as Record<string, unknown>, `${prefix}${key}.`))
    }
  }
  return out
}
