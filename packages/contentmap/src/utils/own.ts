/**
 * `target[key] = value`, kept as an own property when the key is `__proto__`.
 *
 * Assigning that key calls the setter every plain object inherits: it swaps
 * the object's prototype for the value, or ignores a primitive, and either way
 * the field is gone. Content parsed from JSON or YAML holds `__proto__` as an
 * ordinary own key, so every copy made by assignment has to go through here.
 */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true
    })
  } else {
    target[key] = value
  }
}

/**
 * A copy of the arrays and plain objects in `value`; anything else is shared.
 *
 * For data that is kept while a transform is handed it. `structuredClone`
 * would refuse a function and flatten a class instance, and a loader may
 * return either.
 */
export function copyPlain<T>(value: T, seen: Map<object, unknown> = new Map()): T {
  if (value === null || typeof value !== 'object') return value
  const known = seen.get(value)
  if (known !== undefined) return known as T
  if (Array.isArray(value)) {
    const list: unknown[] = []
    seen.set(value, list)
    for (const item of value) list.push(copyPlain(item, seen))
    return list as T
  }
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const out: Record<string, unknown> = {}
  seen.set(value, out)
  for (const [key, item] of Object.entries(value)) setOwn(out, key, copyPlain(item, seen))
  return out as T
}
