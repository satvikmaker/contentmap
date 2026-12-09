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
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  } else {
    target[key] = value
  }
}
