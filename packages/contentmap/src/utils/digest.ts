import { createHash } from 'node:crypto'
import { setOwn } from './own.ts'

/**
 * Content digest. Non-cryptographic use — this keys the incremental cache.
 *
 * sha1 via node:crypto measured 5.6ms for 10,000 buffers, i.e. free next to the
 * ~516ms those same reads cost. That makes an extra wasm-hash dependency
 * unjustifiable, so we deviate from the spec's nominal xxhash64 here.
 */
export function digest(input: string | Uint8Array): string {
  return createHash('sha1').update(input).digest('hex')
}

/** Cache-key hash. Distinct from `digest` so the two can diverge later. */
export function cacheKey(...parts: readonly string[]): string {
  return cacheKeyOf(parts)
}

/**
 * `cacheKey` over a list, for one as long as a collection.
 *
 * `cacheKey(...list)` passes every element as an argument, and past ~125k
 * strings that overflows the stack: `ctx.documents()` of a collection that
 * size failed with "Maximum call stack size exceeded". The same digest.
 */
export function cacheKeyOf(parts: Iterable<string>): string {
  const h = createHash('sha256')
  for (const p of parts) h.update(p).update('\0')
  return h.digest('hex')
}

/**
 * Deterministic JSON. Plain-object keys are sorted so structurally equal inputs
 * always produce the same cache key regardless of insertion order —
 * content-collections uses raw `JSON.stringify` and takes spurious misses.
 */
export function stableStringify(value: unknown): string {
  // `undefined` alone has no JSON, and JSON.stringify returns undefined for it.
  return JSON.stringify(value, replaceForKey) ?? 'undefined'
}

/**
 * What JSON would drop or refuse, written out so that different values stay
 * different. `{}` stood for every Map, Set and RegExp, so two calls whose
 * input differed only there shared a cache entry, and a BigInt threw. Values
 * JSON can hold are untouched: their keys, and every stored entry, stay valid.
 */
function replaceForKey(this: unknown, key: string, val: unknown): unknown {
  if (typeof val === 'bigint') return { $bigint: String(val) }
  if (typeof val === 'number' && !Number.isFinite(val)) return { $number: String(val) }
  if (val === null || typeof val !== 'object') return val
  // A Buffer has already been through its own toJSON, one array item per byte.
  const source = (this as Record<string, unknown>)[key]
  if (ArrayBuffer.isView(source)) {
    return {
      $bytes: digest(new Uint8Array(source.buffer, source.byteOffset, source.byteLength)),
      type: source.constructor.name
    }
  }
  if (Array.isArray(val)) return val
  if (val instanceof Map) return { $map: [...val] }
  if (val instanceof Set) return { $set: [...val] }
  if (val instanceof RegExp) return { $regexp: String(val) }
  const proto: unknown = Object.getPrototypeOf(val)
  if (proto !== Object.prototype && proto !== null) return val
  return sortKeys(val as Record<string, unknown>)
}

function sortKeys(source: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {}
  for (const k of Object.keys(source).sort()) setOwn(sorted, k, source[k])
  return sorted
}
