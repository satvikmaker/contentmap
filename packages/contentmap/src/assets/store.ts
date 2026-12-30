import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { digest as hashOf } from '../utils/digest.ts'
import { readCacheFile, withFdRetry, writeFileAtomic } from '../utils/fd.ts'
import { mapLimit } from '../utils/limit.ts'
import { expandTemplate, joinUrl } from './naming.ts'

const COPY_CONCURRENCY = 32

/** Two different files expanded to one emitted name. */
export class AssetNameCollisionError extends Error {
  override readonly name = 'AssetNameCollisionError'
  readonly hint =
    'Put `[hash]` in `output.assetsName` (the default is `[name]-[hash:8].[ext]`), or rename one of the files.'
  constructor(emitted: string, first: string, second: string) {
    super(`"${first}" and "${second}" both emit "${emitted}"`)
  }
}

export interface RegisteredAsset {
  /** Public URL, suffix included. */
  src: string
  /** Emitted filename. */
  name: string
  sourcePath: string
  digest: string
  size: number
  buffer: Uint8Array
}

interface Entry {
  sourcePath: string
  digest: string
  size: number
  mtimeMs: number
}

/**
 * Registers assets during a build and copies them once at the end.
 *
 * Deferring the copy means a file referenced by fifty documents is read, hashed
 * and written exactly once, and the transform hot path stays pure. It also
 * gives us the ownership map, which is what makes deletion and invalidation
 * work rather than leaving orphans behind forever.
 */
export class AssetStore {
  /** Told when the manifest of what was emitted cannot be read. */
  #warn: ((message: string) => void) | undefined

  constructor(warn?: (message: string) => void) {
    this.#warn = warn
  }

  /** name -> what to copy there. */
  #entries = new Map<string, Entry>()
  /** documentId -> names it referenced this build. */
  #owners = new Map<string, Set<string>>()
  /** absolute source path -> digest, for detecting a changed asset. */
  #digests = new Map<string, string>()
  /** Buffers held only until flush, so a copy never re-reads. */
  #buffers = new Map<string, Uint8Array>()
  /**
   * Every asset seen this session, surviving reset().
   *
   * A rebuild reuses cached documents, which never re-register their assets.
   * Without this the copier would see them as orphans and delete files the
   * emitted HTML still points at.
   */
  #known = new Map<string, Entry>()

  /** sourcePath -> in-flight or completed read, so N references cost one read. */
  #reads = new Map<string, Promise<{ buffer: Uint8Array; digest: string; mtimeMs: number }>>()

  async register(options: {
    sourcePath: string
    template: string
    base: string
    suffix: string
    ownerId: string
  }): Promise<RegisteredAsset> {
    const { sourcePath, template, base, suffix, ownerId } = options

    // A document that shows the same image five times should read and hash it
    // once, not five times.
    let read = this.#reads.get(sourcePath)
    if (!read) {
      read = (async () => {
        const [buffer, info] = await Promise.all([
          withFdRetry(() => readFile(sourcePath)),
          stat(sourcePath)
        ])
        return { buffer, digest: hashOf(buffer), mtimeMs: info.mtimeMs }
      })()
      this.#reads.set(sourcePath, read)
    }
    const { buffer, digest, mtimeMs } = await read
    const name = expandTemplate(template, sourcePath, digest)

    // Without `[hash]` in the template, two different files can expand to one
    // name. Taking the second meant both documents showed it.
    const claimed = this.#entries.get(name)
    if (claimed && claimed.digest !== digest) {
      throw new AssetNameCollisionError(name, claimed.sourcePath, sourcePath)
    }

    const entry: Entry = { sourcePath, digest, size: buffer.byteLength, mtimeMs }
    this.#entries.set(name, entry)
    this.#known.set(name, entry)
    this.#buffers.set(name, buffer)
    this.#digests.set(sourcePath, digest)

    const owned = this.#owners.get(ownerId)
    if (owned) owned.add(name)
    else this.#owners.set(ownerId, new Set([name]))

    return {
      src: joinUrl(base, name) + suffix,
      name,
      sourcePath,
      digest,
      size: buffer.byteLength,
      buffer
    }
  }

  /** Assets a document referenced, for the store entry and for invalidation. */
  ownedBy(documentId: string): string[] {
    return [...(this.#owners.get(documentId) ?? [])].sort()
  }

  /** What a document depends on, for detecting a changed asset next build. */
  dependencies(documentId: string): AssetDependency[] {
    const out: AssetDependency[] = []
    for (const name of this.#owners.get(documentId) ?? []) {
      const entry = this.#entries.get(name)
      if (entry) {
        out.push({
          path: entry.sourcePath,
          digest: entry.digest,
          mtimeMs: entry.mtimeMs,
          size: entry.size
        })
      }
    }
    return out.sort((a, b) => a.path.localeCompare(b.path))
  }

  /**
   * Carry a cached document's assets forward so they are not treated as orphans.
   *
   * `deps` are the files the document was built from. A name this build has
   * already given to a file outside them is the hashless collision `register`
   * refuses, met from the other side: the cached document would silently show
   * the other file.
   */
  adopt(documentId: string, names: readonly string[], deps: readonly AssetDependency[] = []): void {
    for (const name of names) {
      const claimed = this.#entries.get(name)
      if (!claimed || deps.length === 0 || deps.some(d => d.digest === claimed.digest)) continue
      const own = deps.find(d => basename(d.path) === basename(claimed.sourcePath)) ?? deps[0]!
      throw new AssetNameCollisionError(name, claimed.sourcePath, own.path)
    }
    this.#owners.set(documentId, new Set(names))
    for (const name of names) {
      const entry = this.#known.get(name)
      if (entry) this.#entries.set(name, entry)
    }
  }

  /**
   * Has any of these files changed on disk?
   *
   * mtime and size first, because that is one stat against a read plus a hash;
   * the digest is only consulted when either moved, so a touched-but-identical
   * file does not invalidate anything.
   *
   * Size is checked alongside mtime for the same reason the source collector
   * does it: mtime has millisecond resolution, and an image replaced within the
   * same millisecond would otherwise be called unchanged and the document never
   * rebuilt. Free from the stat already made.
   */
  async changed(deps: readonly AssetDependency[]): Promise<boolean> {
    for (const dep of deps) {
      const info = await stat(dep.path).catch(() => undefined)
      // Still not there is no change for a file recorded as missing.
      if (!info && dep.digest === 'missing') continue
      if (!info) return true
      if (info.mtimeMs === dep.mtimeMs && info.size === dep.size) continue
      const buffer = await withFdRetry(() => readFile(dep.path)).catch(() => undefined)
      if (!buffer || hashOf(buffer) !== dep.digest) return true
    }
    return false
  }

  reset(): void {
    this.#entries.clear()
    this.#owners.clear()
    this.#buffers.clear()
    this.#reads.clear()
  }

  /**
   * Remove assets we previously wrote that are no longer referenced, then copy
   * everything registered.
   *
   * Cleanup is driven by a manifest of what WE emitted, never by listing the
   * directory. The output directory is usually inside `public/`, which belongs
   * to the user: deleting everything unrecognised there destroys favicons,
   * robots.txt, and anything another tool put beside our files. Velite never
   * cleans up at all, so a long-lived project accumulates unreachable assets —
   * the fix for that must not be worse than the problem.
   */
  async flush(
    outDir: string,
    manifestPath: string,
    dryRun = false
  ): Promise<{ written: number; removed: number }> {
    if (dryRun) return { written: 0, removed: 0 }

    const previous = await readManifest(manifestPath, this.#warn)
    if (this.#entries.size === 0) {
      const removed = await this.#removeUnreferenced(outDir, [...previous.keys()])
      await writeManifest(manifestPath, this.#entries)
      return { written: 0, removed }
    }
    await mkdir(outDir, { recursive: true })

    // Before the copies: on macOS and Windows `Logo-1a2b.png` and
    // `logo-1a2b.png` are one file. After a rename that changed only the case,
    // the copy found it there and wrote nothing, and then it was removed.
    const removed = await this.#removeUnreferenced(outDir, [...previous.keys()])
    const names = [...this.#entries.keys()]
    let written = 0
    await mapLimit(names, COPY_CONCURRENCY, async name => {
      const target = join(outDir, name)
      // A file already there with the right size is the right bytes only if
      // the name says which bytes. The default template embeds the hash; one
      // without `[hash]` does not, so the digest we last wrote under the name
      // has to match as well, or a same-size replacement is never copied.
      const entry = this.#entries.get(name)!
      const existing = await stat(target).catch(() => undefined)
      const addressed = name.includes(entry.digest.slice(0, 8))
      if (
        existing &&
        existing.size === entry.size &&
        (addressed || previous.get(name) === entry.digest)
      ) {
        return
      }
      await mkdir(dirname(target), { recursive: true })
      const buffer =
        this.#buffers.get(name) ?? (await withFdRetry(() => readFile(entry.sourcePath)))
      await withFdRetry(() => writeFile(target, buffer))
      written++
    })

    this.#buffers.clear()
    await writeManifest(manifestPath, this.#entries)
    return { written, removed }
  }

  /** Remove only names we recorded emitting and no longer need. */
  async #removeUnreferenced(outDir: string, previous: readonly string[]): Promise<number> {
    const stale = previous.filter(name => !this.#entries.has(name))
    if (stale.length === 0) return 0
    await mapLimit(stale, COPY_CONCURRENCY, async name => {
      await rm(join(outDir, name), { force: true })
    })
    return stale.length
  }
}

/** Emitted name -> digest of the bytes written under it. */
async function readManifest(
  path: string,
  warn: ((message: string) => void) | undefined
): Promise<Map<string, string | undefined>> {
  // Absent means nothing recorded. Corrupt means the same, but is reported:
  // the files it listed can no longer be cleaned up.
  const parsed = await readCacheFile(path, warn)
  // Older manifests were a bare list of names, with no digests.
  if (Array.isArray(parsed)) {
    return new Map(parsed.filter(n => typeof n === 'string').map(n => [n, undefined]))
  }
  if (parsed && typeof parsed === 'object') {
    return new Map(
      Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string')
    )
  }
  return new Map()
}

async function writeManifest(path: string, entries: ReadonlyMap<string, Entry>): Promise<void> {
  const sorted = [...entries.keys()].sort().map(name => [name, entries.get(name)!.digest])
  await writeFileAtomic(path, JSON.stringify(Object.fromEntries(sorted)))
}

export interface AssetDependency {
  path: string
  digest: string
  mtimeMs: number
  /** Paired with mtimeMs so a same-millisecond replacement is still seen. */
  size: number
}

export type { Entry as AssetEntry }
