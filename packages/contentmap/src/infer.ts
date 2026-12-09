import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { CollectionDefinition, DocumentMeta, UserConfig } from './types.ts'

/**
 * Type-level plumbing for the generated `.d.ts`.
 *
 * The emitted declaration imports the user's own config and pulls types back
 * out through these helpers, so the generated types can never drift from the
 * config and inference flows through arbitrary schemas without us generating a
 * structural type tree.
 */
export type InferSchema<T> = T extends StandardSchemaV1<unknown, infer Out> ? Out : never

type Collections<C> = C extends UserConfig ? C['collections'] : never

/**
 * The full document type for collection `K`, including `_meta`.
 *
 * A collection with a `transform` is typed by what the transform returns, not
 * by the schema: derived fields such as rendered HTML and reading time exist
 * only after it runs.
 */
export type InferDoc<C, K extends keyof Collections<C> & string> =
  Collections<C>[K] extends CollectionDefinition<infer S, infer Out>
    ? (unknown extends Out ? InferSchema<S> : Out) extends infer Data
      ? Data extends Record<string, unknown>
        ? Data & { _meta: DocumentMeta }
        : never
      : never
    : never

/** What `heavy` defaults to. Mirrors DEFAULT_HEAVY in config/resolve.ts. */
type DefaultHeavy = 'content' | 'html' | 'mdx' | 'body' | 'raw'

/**
 * The fields a definition lists under `option`, wrapped as `[fields]`, or
 * `null` when it lists none the compiler can name.
 *
 * Optional on purpose. defineCollection returns `index?:`, and requiring the
 * property here is why every list it returned was ignored. The element type is
 * read by indexed access rather than `infer`, because the property is an
 * intersection with CollectionDefinition's own `readonly string[]`, and
 * inferring through that turns `index: []` into `string`. The `[fields]`
 * wrapper keeps `[]`, which yields `never`, apart from "no list". A plain
 * `string[]` names no fields, so it counts as no list.
 */
type Listed<Def, Option extends 'index' | 'heavy'> = Def extends {
  readonly [P in Option]?: infer L
}
  ? NonNullable<L> extends readonly unknown[]
    ? string extends NonNullable<L>[number]
      ? null
      : [NonNullable<L>[number]]
    : null
  : null

/**
 * The keys an index row carries: the `index` list when there is one, otherwise
 * every field that is not heavy. A custom `heavy` replaces the default list
 * rather than adding to it, as it does at runtime.
 */
type IndexKeys<Def, Doc> =
  Listed<Def, 'index'> extends [infer F]
    ? F | '_meta'
    : Exclude<keyof Doc, Listed<Def, 'heavy'> extends [infer H] ? H : DefaultHeavy>

/**
 * The index type.
 *
 * When a collection declares an explicit `index` list, only those fields are
 * carried — so the type must narrow to match, or it promises fields the runtime
 * dropped. Otherwise it is the document minus heavy fields.
 *
 * Identity lives in `_meta.id`, not a synthetic top-level `id` — a synthetic
 * field would shadow a user's own `id` (authors commonly declare one) and would
 * not be a member of the document type, breaking `Query<T, K extends keyof T>`.
 */
export type InferIndex<C, K extends keyof Collections<C> & string> = Pick<
  InferDoc<C, K>,
  IndexKeys<Collections<C>[K], InferDoc<C, K>> & keyof InferDoc<C, K>
>
