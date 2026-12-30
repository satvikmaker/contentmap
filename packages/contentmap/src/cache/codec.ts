/**
 * Structured JSON for cached values.
 *
 * Plain JSON would silently turn a cached `Date` into a string on the next
 * build — a value that changes shape depending on whether the cache was warm is
 * the worst kind of bug to chase. This covers what the serializer can emit, and
 * binary data, which a transform hands to `ctx.emitFile()`.
 */

import { isoOf } from '../utils/date.ts'
import { setOwn } from '../utils/own.ts'

type Tagged = { $: string; v: unknown }

/** Binary values, stored as their type's name and their bytes in base64. */
const BINARY: Record<string, new (buffer: ArrayBuffer) => ArrayBufferView> = {
  Uint8Array,
  Uint8ClampedArray,
  Int8Array,
  Uint16Array,
  Int16Array,
  Uint32Array,
  Int32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
  DataView
}

export function encode(value: unknown): unknown {
  if (value === undefined) return { $: 'undefined', v: 0 }
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return { $: 'bigint', v: value.toString() }
    // JSON has no NaN or Infinity: it writes null for each.
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return { $: 'number', v: String(value) }
    }
    return value
  }
  if (value instanceof Date) {
    return { $: 'date', v: Number.isNaN(value.getTime()) ? null : isoOf(value) }
  }
  const type = binaryTypeOf(value)
  if (type !== undefined) return { $: 'bytes', v: [type, bytesOf(value).toString('base64')] }
  if (value instanceof RegExp) return { $: 'regexp', v: [value.source, value.flags] }
  if (value instanceof URL) return { $: 'url', v: value.href }
  if (value instanceof Map) {
    return { $: 'map', v: [...value.entries()].map(([k, v]) => [encode(k), encode(v)]) }
  }
  if (value instanceof Set) return { $: 'set', v: [...value].map(encode) }
  if (Array.isArray(value)) return value.map(encode)

  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) setOwn(out, k, encode(v))
  // A plain object whose own key is `$` would be mistaken for a tag on decode.
  return '$' in out ? { $: 'object', v: out } : out
}

export function decode(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(decode)

  const tagged = value as Partial<Tagged>
  if (typeof tagged.$ === 'string' && 'v' in tagged) {
    switch (tagged.$) {
      case 'undefined':
        return undefined
      case 'bigint':
        return BigInt(tagged.v as string)
      case 'number':
        return Number(tagged.v)
      case 'date':
        return new Date((tagged.v as string | null) ?? Number.NaN)
      case 'bytes': {
        const [type, base64] = tagged.v as [string, string]
        const bytes = Buffer.from(base64, 'base64')
        if (type === 'Buffer') return bytes
        // A copy: a short Buffer is a view into a pool other Buffers share.
        const buffer = Uint8Array.from(bytes).buffer
        return type === 'ArrayBuffer' ? buffer : new BINARY[type]!(buffer)
      }
      case 'regexp': {
        const [source, flags] = tagged.v as [string, string]
        return new RegExp(source, flags)
      }
      case 'url':
        return new URL(tagged.v as string)
      case 'map':
        return new Map((tagged.v as [unknown, unknown][]).map(([k, v]) => [decode(k), decode(v)]))
      case 'set':
        return new Set((tagged.v as unknown[]).map(decode))
      case 'object':
        // Its fields, not itself: it is wrapped because it has a `$` of its
        // own, which decoding it again would take for a tag.
        return decodeFields(tagged.v as Record<string, unknown>)
    }
  }
  return decodeFields(value as Record<string, unknown>)
}

function decodeFields(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) setOwn(out, k, decode(v))
  return out
}

function binaryTypeOf(value: object): string | undefined {
  if (Buffer.isBuffer(value)) return 'Buffer'
  if (value instanceof ArrayBuffer) return 'ArrayBuffer'
  return ArrayBuffer.isView(value) ? value.constructor.name : undefined
}

function bytesOf(value: object): Buffer {
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  const { buffer, byteOffset, byteLength } = value as ArrayBufferView
  return Buffer.from(buffer as ArrayBuffer, byteOffset, byteLength)
}

/**
 * What in a value `encode` cannot bring back as it was, or undefined.
 *
 * Such a value changes shape between the build that computes it and the one
 * that reads it: a method disappears, a class instance becomes a plain object.
 */
export function unencodable(
  value: unknown,
  path = '',
  above: readonly object[] = []
): string | undefined {
  const at = path === '' ? '' : ` at \`${path.replace(/^\./, '')}\``
  if (typeof value === 'function' || typeof value === 'symbol') return `a ${typeof value}${at}`
  if (value === null || typeof value !== 'object') return undefined
  if (above.includes(value)) return `a circular reference${at}`
  if (value instanceof Date || value instanceof RegExp || value instanceof URL) return undefined

  const type = binaryTypeOf(value)
  if (type !== undefined) {
    return type in BINARY || type === 'Buffer' || type === 'ArrayBuffer'
      ? undefined
      : `a ${type}${at}`
  }

  const inside = [...above, value]
  const list = value instanceof Map ? [...value].flat() : value instanceof Set ? [...value] : value
  if (Array.isArray(list)) {
    for (const [i, item] of list.entries()) {
      const found = unencodable(item, `${path}[${i}]`, inside)
      if (found) return found
    }
    return undefined
  }
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    return `an instance of ${(value.constructor as { name?: string } | undefined)?.name ?? 'a class'}${at}`
  }
  for (const [key, item] of Object.entries(value)) {
    const found = unencodable(item, `${path}.${key}`, inside)
    if (found) return found
  }
  return undefined
}
