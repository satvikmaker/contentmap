import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { decode, encode } from '../cache/codec.ts'
import { screenForSecrets } from '../security/secrets.ts'
import { readCacheFile, writeFileAtomic } from '../utils/fd.ts'
import type { LoadedRecord, MetaStore } from './types.ts'

interface Persisted {
  meta: Record<string, string>
  records: LoadedRecord[]
  /**
   * A successful fetch was saved. An empty feed is still a snapshot; without
   * this it could not be told apart from a cold cache.
   */
  saved?: true
}

/**
 * On-disk state for remote collections: revalidation tokens plus the last
 * successful payload.
 *
 * The snapshot is what makes an offline build, a 304 response and a frozen
 * build all cheap — none of them need to refetch or reparse. It is also why
 * everything written here is screened for credentials first: this file lives in
 * the repository's output directory and is the obvious place for a token to
 * leak into.
 */
export class RemoteStore {
  #dir: string
  #warn: ((message: string) => void) | undefined
  #loaded = new Map<string, Persisted>()
  #dirty = new Set<string>()
  /** Collections the builder screened with its own policy this build. */
  #screened = new Set<string>()

  constructor(dir: string, warn?: (message: string) => void) {
    this.#dir = dir
    this.#warn = warn
  }

  async load(collection: string): Promise<Persisted> {
    const existing = this.#loaded.get(collection)
    if (existing) return existing
    let parsed: Persisted = { meta: {}, records: [] }
    // Absent is a cold cache; corrupt is the same, but said out loud.
    const file = this.#file(collection)
    const json = await readCacheFile(file, this.#warn)
    if (json !== undefined) {
      try {
        // Through the codec, not plain JSON: a mapper returning a Date must get a
        // Date back, or the next build fails validation on unchanged content.
        const raw: unknown = decode(json)
        if (raw && typeof raw === 'object') parsed = { ...parsed, ...(raw as Persisted) }
      } catch (error) {
        this.#warn?.(`Ignoring corrupt cache file ${file}: ${(error as Error).message}`)
      }
    }
    this.#loaded.set(collection, parsed)
    return parsed
  }

  metaStore(collection: string): MetaStore {
    const state = this.#loaded.get(collection)!
    return {
      get: key => state.meta[key],
      set: (key, value) => {
        state.meta[key] = value
        this.#dirty.add(collection)
      },
      delete: key => {
        delete state.meta[key]
        this.#dirty.add(collection)
      }
    }
  }

  snapshot(collection: string): LoadedRecord[] | undefined {
    const state = this.#loaded.get(collection)
    // Files written before `saved` existed count only when they hold records.
    return state && (state.saved === true || state.records.length > 0) ? state.records : undefined
  }

  save(collection: string, records: readonly LoadedRecord[]): void {
    const state = this.#loaded.get(collection)!
    state.records = [...records]
    state.saved = true
    this.#dirty.add(collection)
  }

  /**
   * What the next flush writes for `collection`: undefined when nothing
   * changed. For the builder, which screens it with its own policy before
   * anything is written, and then calls `screened()`.
   */
  unflushed(collection: string): Readonly<Persisted> | undefined {
    return this.#dirty.has(collection) ? this.#loaded.get(collection) : undefined
  }

  /** The builder has screened `collection`'s pending state; flush need not. */
  screened(collection: string): void {
    this.#screened.add(collection)
  }

  async flush(dryRun = false): Promise<void> {
    if (dryRun || this.#dirty.size === 0) return
    for (const collection of this.#dirty) {
      const state = this.#loaded.get(collection)
      if (!state) continue
      // Refuse to persist anything that looks like a credential. Redacting
      // silently would leave the user believing a value round-trips when it
      // does not, so this is a build error. Strict here, a shape included,
      // unless the builder already screened it under `onSecretPattern`.
      if (!this.#screened.has(collection)) {
        screenForSecrets(state, `remote cache for collection "${collection}"`)
      }
      await writeFileAtomic(this.#file(collection), JSON.stringify(encode(state)))
    }
    this.#dirty.clear()
    this.#screened.clear()
  }

  /** Drop snapshots for collections that are no longer configured. */
  async pruneTo(names: readonly string[], dryRun = false): Promise<void> {
    if (dryRun) return
    const keep = new Set(names.map(n => this.#basename(n)))
    const present = await readdir(this.#dir).catch(() => [] as string[])
    for (const file of present) {
      if (!file.endsWith('.json') || keep.has(file.slice(0, -5))) continue
      this.#loaded.delete(file.slice(0, -5))
      await rm(join(this.#dir, file), { force: true })
    }
  }

  #basename(collection: string): string {
    return collection.replace(/[^A-Za-z0-9_-]/g, '_')
  }

  #file(collection: string): string {
    return join(this.#dir, `${this.#basename(collection)}.json`)
  }
}
