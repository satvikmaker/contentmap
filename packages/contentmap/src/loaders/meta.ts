import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { decode, encode } from '../cache/codec.ts'
import { screenForSecrets } from '../security/secrets.ts'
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
  #loaded = new Map<string, Persisted>()
  #dirty = new Set<string>()

  constructor(dir: string) {
    this.#dir = dir
  }

  async load(collection: string): Promise<Persisted> {
    const existing = this.#loaded.get(collection)
    if (existing) return existing
    let parsed: Persisted = { meta: {}, records: [] }
    try {
      // Through the codec, not plain JSON: a mapper returning a Date must get a
      // Date back, or the next build fails validation on unchanged content.
      const raw: unknown = decode(JSON.parse(await readFile(this.#file(collection), 'utf8')))
      if (raw && typeof raw === 'object') parsed = { ...parsed, ...(raw as Persisted) }
    } catch {
      // absent or unreadable — a cold cache is not an error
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

  async flush(dryRun = false): Promise<void> {
    if (dryRun || this.#dirty.size === 0) return
    await mkdir(this.#dir, { recursive: true })
    for (const collection of this.#dirty) {
      const state = this.#loaded.get(collection)
      if (!state) continue
      // Refuse to persist anything that looks like a credential. Redacting
      // silently would leave the user believing a value round-trips when it
      // does not, so this is a build error.
      screenForSecrets(state, `remote cache for collection "${collection}"`)
      await writeFile(this.#file(collection), JSON.stringify(encode(state)), 'utf8')
    }
    this.#dirty.clear()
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
