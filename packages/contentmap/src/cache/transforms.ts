import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { cacheKey, stableStringify } from '../utils/digest.ts'
import { readCacheFile, writeFileAtomic } from '../utils/fd.ts'
import { cacheFileName } from '../utils/paths.ts'
import { decode, encode, unencodable } from './codec.ts'

type DocumentCache = Record<string, unknown>
type CollectionCache = Record<string, DocumentCache>

/**
 * An object keyed by document id, with no prototype to find ids on: a
 * document `constructor.md` had `Object` for its entry, and wrote its results
 * onto it.
 */
function record(from?: unknown): CollectionCache {
  const out = Object.create(null) as CollectionCache
  return from && typeof from === 'object' ? Object.assign(out, from) : out
}

/**
 * On-disk cache for expensive work inside a transform.
 *
 * Keyed on the config digest as well as the input, so any semantic config
 * change invalidates everything without the user thinking about it.
 *
 * One file per collection rather than one per key: content-collections writes a
 * file per cache entry plus a mapping index, which at ten thousand documents is
 * tens of thousands of tiny files, and it never garbage-collects them — deleting
 * a document leaves its cache behind forever.
 */
export class TransformCache {
  #dir: string
  #configDigest: string
  #loaded = new Map<string, CollectionCache>()
  #reading = new Map<string, Promise<CollectionCache>>()
  #next = new Map<string, CollectionCache>()
  #dirty = new Set<string>()
  #warn: ((message: string) => void) | undefined
  #warned = new Set<string>()

  constructor(dir: string, configDigest: string, warn?: (message: string) => void) {
    this.#dir = dir
    this.#configDigest = configDigest
    this.#warn = warn
  }

  keyFor(input: unknown, userKey: string | undefined, fn?: () => unknown): string {
    // The function's own source, when no `key` names it. Two different
    // computations over one input otherwise shared an entry: right on the
    // build that ran both, and on every later one the first call got the
    // second one's result.
    const work = userKey ?? (fn === undefined ? '' : String(fn))
    return cacheKey(this.#configDigest, stableStringify(input), work)
  }

  #load(collection: string): Promise<CollectionCache> {
    const existing = this.#loaded.get(collection)
    if (existing) return Promise.resolve(existing)
    // One read for all who ask. The documents of a collection start together,
    // and each of the first 64 read and parsed the whole file.
    let reading = this.#reading.get(collection)
    if (reading === undefined) {
      reading = this.#read(collection).finally(() => this.#reading.delete(collection))
      this.#reading.set(collection, reading)
    }
    return reading
  }

  async #read(collection: string): Promise<CollectionCache> {
    // Absent is a cold cache; corrupt is the same, but said out loud.
    const raw = await readCacheFile(this.#file(collection), this.#warn)
    const parsed: CollectionCache = record(raw)
    this.#loaded.set(collection, parsed)
    return parsed
  }

  /** Run `fn` unless an identical call is already on disk. */
  async through<T>(
    collection: string,
    documentId: string,
    input: unknown,
    fn: () => Promise<T> | T,
    userKey?: string
  ): Promise<T> {
    const key = this.keyFor(input, userKey, fn)
    const stored = await this.#load(collection)
    const hit = stored[documentId]?.[key]

    const target = this.#next.get(collection) ?? record()
    this.#next.set(collection, target)
    const doc = target[documentId] ?? {}
    target[documentId] = doc

    if (hit !== undefined) {
      doc[key] = hit
      return decode(hit) as T
    }

    const produced = await fn()
    const problem = unencodable(produced)
    if (problem !== undefined) {
      // Computed again by every build, which is slow and right. Stored, it
      // would be right on the build that computed it and wrong on the next.
      this.#warnOnce(
        `ctx.cache() in "${collection}" cannot store a result holding ${problem}, so it runs on every build. Return plain data from it.`
      )
      return produced
    }
    doc[key] = encode(produced)
    this.#dirty.add(collection)
    return produced
  }

  #warnOnce(message: string): void {
    if (this.#warned.has(message)) return
    this.#warned.add(message)
    this.#warn?.(message)
  }

  /**
   * Carry a cached document's entries forward.
   *
   * A document that was not reprocessed never calls `through`, so without this
   * its entries would be dropped as unused and recomputed next build.
   */
  async retain(collection: string, documentId: string): Promise<void> {
    const stored = await this.#load(collection)
    const kept = stored[documentId]
    if (!kept) return
    const target = this.#next.get(collection) ?? record()
    this.#next.set(collection, target)
    target[documentId] = kept
  }

  /**
   * Persist, keeping only what this build used.
   *
   * Entries for documents that no longer exist simply are not written, which is
   * the garbage collection content-collections never performs.
   */
  async flush(dryRun = false): Promise<void> {
    if (dryRun) return
    for (const [collection, data] of this.#next) {
      const before = this.#loaded.get(collection)
      const changed =
        this.#dirty.has(collection) ||
        before === undefined ||
        stableStringify(before) !== stableStringify(data)
      if (!changed) continue
      await writeFileAtomic(this.#file(collection), JSON.stringify(data))
      this.#loaded.set(collection, data)
    }
    this.#dirty.clear()
  }

  /**
   * Remove cache files for collections that no longer exist.
   *
   * Without this, renaming or deleting a collection leaves its cache on disk
   * forever — the same slow accumulation that makes a long-lived
   * content-collections project carry entries for documents that are gone.
   */
  async pruneTo(names: readonly string[], dryRun = false): Promise<void> {
    if (dryRun) return
    const keep = new Set(names.map(n => cacheFileName(n)))
    const present = await readdir(this.#dir).catch(() => [] as string[])
    for (const file of present) {
      if (!file.endsWith('.json') || keep.has(file.slice(0, -5))) continue
      await rm(join(this.#dir, file), { force: true })
    }
  }

  reset(): void {
    this.#next.clear()
    this.#dirty.clear()
  }

  #file(collection: string): string {
    return join(this.#dir, `${cacheFileName(collection)}.json`)
  }
}
