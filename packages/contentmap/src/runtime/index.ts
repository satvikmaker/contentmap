/**
 * The only contentmap code that ships into an application bundle.
 *
 * Constraints, all deliberate:
 *  - zero dependencies, tree-shakeable, target < 1KB minzipped
 *  - no `eval`, no `Function`, no `Proxy` — must run under a strict CSP and on
 *    React Native, which is where all three incumbents' MDX output fails
 *  - chainable methods return a view over the same backing array; nothing is
 *    copied until a terminal method
 *  - `load()` is the ONLY method that triggers a dynamic import
 */

import type { IndexMeta } from '../infer.ts'

/** A lazily imported document module, as the generated index emits it. */
export type ModuleLoader<T> = () => Promise<{ default: T }>

/**
 * One row as a query hands it back: `Pick<T, K>`, except that `_meta` is `M`,
 * what the index actually carries. `T` is the whole document, whose `_meta`
 * has more, and reading `row._meta.fileName` compiled and gave undefined. The
 * rest is on the document: `load(id)`.
 */
type Row<T, K extends keyof T, M> = { [P in K]: P extends '_meta' ? M : T[P] }

/**
 * A `where` callback. Declared as a method so its parameter is bivariant.
 *
 * As a plain function type it made `Query` invariant in `M`: a `bundle`
 * query, whose rows carry the document's whole `_meta`, was not assignable
 * to `Query<Post, keyof PostIndex>`, the type a 1.2 project wrote for a
 * helper taking any query. Rows with more `_meta` are still rows, and
 * `all()` keeps the other direction an error.
 */
type Predicate<R> = { bivariant(row: R): boolean }['bivariant']

/**
 * `K` is what a row will be projected to; `I` is what the index actually
 * holds, and never narrows.
 *
 * Keeping them apart is what lets you select the two fields you render and
 * still sort by a third. Chaining `select` does not drop anything at the
 * time — projection happens once, at the terminal call — so restricting
 * `sortBy` to the projection forbade something the runtime does correctly.
 * "Give me title and slug, newest first" is the ordinary way to ask, and it
 * failed to compile.
 *
 * `I` defaults to `K`, so `Query<Post, keyof PostIndex>` as the generated
 * index emits it keeps meaning exactly what it did.
 *
 * `M` is the `_meta` of a row. A `modules` index keeps identity only, the
 * default. A `bundle` index holds whole documents, so its generated
 * declaration passes the document's own `_meta`.
 */
export interface Query<T, K extends keyof T = keyof T, I extends keyof T = K, M = IndexMeta> {
  /** Narrow the projection. Chaining only ever narrows further. */
  select<S extends keyof T>(...keys: S[]): Query<T, Extract<S, K>, I, M>
  where(predicate: Partial<Row<T, I, M>> | Predicate<Row<T, I, M>>): Query<T, K, I, M>
  sortBy<F extends I>(field: F, direction?: 'asc' | 'desc'): Query<T, K, I, M>
  limit(n: number): Query<T, K, I, M>
  skip(n: number): Query<T, K, I, M>
  /** Keyed by the field's value in the index row, which for `_meta` is `M`. */
  groupBy<F extends I>(field: F): Map<Row<T, I, M>[F], Row<T, K, M>[]>

  all(): Row<T, K, M>[]
  first(): Row<T, K, M> | undefined
  count(): number
  ids(): string[]

  /** Full document including heavy fields. Bundles ONE document. */
  load(id: string): Promise<T>
  loadAll(): Promise<T[]>
}

interface State<T> {
  /** The row with this id, whatever the query was narrowed to. */
  readonly find: (id: string) => Record<string, unknown> | undefined
  readonly modules: Record<string, ModuleLoader<T>>
  readonly keys: readonly string[] | null
  readonly rows: readonly Record<string, unknown>[]
}

function project(
  rows: readonly Record<string, unknown>[],
  keys: readonly string[] | null
): Record<string, unknown>[] {
  // A copy, not the backing array: handing that out let `all().sort()` or
  // `.pop()` rewrite the collection for every later query.
  if (!keys) return rows.slice()
  const out: Record<string, unknown>[] = []
  for (const row of rows) {
    // `_meta` is always carried: it holds identity, so dropping it would break
    // load()/ids() on a projected query.
    const picked: Record<string, unknown> = { _meta: row['_meta'] }
    for (const k of keys) if (k in row) picked[k] = row[k]
    out.push(picked)
  }
  return out
}

/**
 * Field equality. Two equal Dates are two objects, so `===` says they differ:
 * where({ date }) matched nothing and sortBy called a tie unequal both ways.
 */
function same(a: unknown, b: unknown): boolean {
  return a === b || (a instanceof Date && b instanceof Date && a.getTime() === b.getTime())
}

/**
 * Nothing, NaN or an invalid date, which have no place in an order. Said to be
 * greater than everything and less than nothing, one of them left the rows
 * around it unsorted.
 */
function isUnordered(value: unknown): boolean {
  if (value === undefined || value === null) return true
  const n = value instanceof Date ? value.getTime() : value
  return n !== n
}

/** Identity lives in `_meta.id`; there is no synthetic top-level `id` field. */
function idOf(row: Record<string, unknown>): string {
  return (row['_meta'] as { id: string }).id
}

function make<T, K extends keyof T, I extends keyof T, M>(state: State<T>): Query<T, K, I, M> {
  const q: Query<T, K, I, M> = {
    select(...next) {
      const keys = state.keys
        ? state.keys.filter(k => (next as string[]).includes(k))
        : (next as string[])
      return make({ ...state, keys })
    },
    where(predicate) {
      const rows =
        typeof predicate === 'function'
          ? state.rows.filter(r => (predicate as (d: unknown) => boolean)(r))
          : state.rows.filter(r => {
              for (const [k, v] of Object.entries(predicate as Record<string, unknown>)) {
                if (!same(r[k], v)) return false
              }
              return true
            })
      return make({ ...state, rows })
    },
    sortBy(field, direction = 'asc') {
      const key = field as unknown as string
      const sign = direction === 'desc' ? -1 : 1
      const rows = [...state.rows].sort((a, b) => {
        const x = a[key]
        const y = b[key]
        // A tie must be 0 both ways, or the stable sort may reorder it.
        if (same(x, y)) return 0
        const last = isUnordered(x)
        if (last || isUnordered(y)) return last ? (isUnordered(y) ? 0 : 1) : -1
        return ((x as number) < (y as number) ? -1 : 1) * sign
      })
      return make({ ...state, rows })
    },
    limit(n) {
      return make({ ...state, rows: state.rows.slice(0, Math.max(0, n)) })
    },
    skip(n) {
      return make({ ...state, rows: state.rows.slice(Math.max(0, n)) })
    },
    groupBy(field) {
      const key = field as unknown as string
      const out = new Map<unknown, Record<string, unknown>[]>()
      // Group on the unprojected row, collect the projected one. Reading the
      // key after projection put every row in a single `undefined` group
      // whenever the field was not selected — a wrong answer rather than an
      // error, which is the worst kind.
      const rows = project(state.rows, state.keys)
      // A Map compares Dates by identity, so every equal date got its own
      // group. Key each instant by the first Date seen for it.
      const dates = new Map<number, Date>()
      for (let i = 0; i < rows.length; i++) {
        let k = state.rows[i]![key]
        if (k instanceof Date) {
          const t = k.getTime()
          if (dates.has(t)) k = dates.get(t)
          else dates.set(t, k)
        }
        const g = out.get(k)
        if (g) g.push(rows[i]!)
        else out.set(k, [rows[i]!])
      }
      return out as Map<Row<T, I, M>[typeof field], Row<T, K, M>[]>
    },
    all() {
      return project(state.rows, state.keys) as Row<T, K, M>[]
    },
    first() {
      const [row] = state.rows
      return row === undefined ? undefined : (project([row], state.keys)[0] as Row<T, K, M>)
    },
    count() {
      return state.rows.length
    },
    ids() {
      return state.rows.map(idOf)
    },
    async load(id) {
      // Own keys only. `modules` is a plain object, so a bare lookup found
      // Object.prototype members: load('constructor') called Object itself.
      // Not Object.hasOwn: that is ES2022, and this file has to run on
      // whatever engine a React Native app ships.
      const loader = Object.prototype.hasOwnProperty.call(state.modules, id)
        ? state.modules[id]
        : undefined
      if (loader) return (await loader()).default
      // `bundle` output inlines whole documents into the index instead of
      // emitting a module per document, so resolve from there. Keeping one
      // Query surface across both formats is why this fallback exists.
      const row = state.find(id)
      if (row) return row as T
      throw new Error(`contentmap: no document with id "${id}"`)
    },
    async loadAll() {
      return Promise.all(state.rows.map(row => q.load(idOf(row))))
    }
  }
  return q
}

/** Called by generated code. Not intended for direct use. */
export function collection<T>(
  index: readonly Record<string, unknown>[],
  modules: Record<string, ModuleLoader<T>>
): Query<T> {
  // Made on the first use. Reading through the index for each document made
  // `loadAll()` of 40,000 take seconds.
  let byId: Map<string, Record<string, unknown>> | undefined
  const find = (id: string): Record<string, unknown> | undefined => {
    if (!byId) byId = new Map(index.map(row => [idOf(row), row]))
    return byId.get(id)
  }
  return make<T, keyof T, keyof T, IndexMeta>({ find, modules, keys: null, rows: index })
}
