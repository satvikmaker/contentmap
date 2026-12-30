import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import {
  codeFrame,
  DiagnosticBag,
  findKeyPosition,
  normalizeParserError
} from './diagnostics/index.ts'
import { importsOf } from './config/load.ts'
import { collectionNameOf, resolveConfig } from './config/resolve.ts'
import { runAfterBuild } from './hooks.ts'
import {
  collectFiles,
  matchFiles,
  metaFor,
  type PreviousState,
  type SourceFile
} from './collect/read.ts'
import { BODY_FIELD, resolveParser } from './parsers/index.ts'
import { declaredFields, validateWithBody, type ValidationResult } from './validate/standard.ts'
import { createTransformContext, isSkipSignal } from './render/index.ts'
import {
  AssetNameCollisionError,
  AssetStore,
  decodePath,
  isImageExtension,
  isRelativeUrl,
  rewriteHtml,
  splitUrl,
  type ResolvedAsset
} from './assets/index.ts'
import {
  cleanOutput,
  createEmitStats,
  emitBarrel,
  emitJsonSchemas,
  emitCollection,
  emitTypes,
  type EmitStats
} from './write/emit.ts'
import { withFdRetry } from './utils/fd.ts'
import { mapLimit } from './utils/limit.ts'
import { cacheKey, cacheKeyOf, digest as digestOf, stableStringify } from './utils/digest.ts'
import { TransformCache } from './cache/index.ts'
import { RemoteStore } from './loaders/meta.ts'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { LoadedRecord, LoaderContext } from './loaders/types.ts'
import { redactSecrets, screener } from './security/secrets.ts'
import { copyPlain } from './utils/own.ts'
import { isWithin, relPosix, suggest, toPosix } from './utils/paths.ts'
import {
  coveredByCollections,
  startWatch,
  type StartedWatch,
  type WatchHandle,
  type WatchOptions
} from './watch/index.ts'

interface ParsedDocument {
  id: string
  meta: DocumentMeta
  validated: Record<string, unknown>
  body: string
  draft: boolean
}

interface CollectionResult {
  entries: StoreEntry[]
  cacheHits: number
}

/** Two collections whose transforms demand each other. */
export class ReferenceCycleError extends Error {
  override readonly name = 'ReferenceCycleError'
  readonly hint: string
  readonly chain: readonly string[]
  constructor(chain: readonly string[]) {
    super(`Reference cycle between collections: ${chain.join(' -> ')}`)
    this.chain = chain
    this.hint =
      'One of these transforms must stop reading the other. Use `reference()` to keep an id instead of embedding the document.'
  }
}

export class UnknownCollectionError extends Error {
  override readonly name = 'UnknownCollectionError'
  readonly hint: string
  constructor(name: string, known: readonly string[]) {
    super(`Unknown collection "${name}"`)
    const guess = suggest(name, known)
    this.hint = guess
      ? `Did you mean "${guess}"?`
      : `Known collections: ${known.join(', ') || '(none)'}`
  }
}

import type { ContextServices } from './render/context.ts'
import type {
  AnyDocument,
  BuildOptions,
  BuildResult,
  BuilderEvent,
  BuilderOptions,
  CollectionDefinition,
  CollectionRef,
  Diagnostic,
  DocumentMeta,
  Image,
  Logger,
  Promisable,
  RefreshOptions,
  RenderInput,
  ResolvedCollection,
  ResolvedConfig,
  Severity,
  StoreEntry
} from './types.ts'

type Listener = (event: BuilderEvent) => void

/**
 * Orchestrates a build.
 *
 * `createBuilder` performs NO io — nothing is globbed, read, parsed or reported
 * until `build()`. Together with the replay buffer below, that closes the hole
 * that let content-collections lose 2,758 of 3,000 documents while exiting 0:
 * it collects inside its constructor, so every read error is emitted before a
 * caller can possibly subscribe.
 */
export class Builder {
  #options: BuilderOptions
  #listeners = new Set<Listener>()
  #buffer: BuilderEvent[] = []
  /** A build has ended, so the next build:start starts a fresh buffer. */
  #ended = false
  #config: ResolvedConfig | undefined
  #previous = new Map<string, Map<string, PreviousState>>()
  #cache = new Map<string, StoreEntry[]>()
  #emitStats: EmitStats | undefined
  #assets = new AssetStore(message => this.#logger.warn(message))
  #transformCache: TransformCache | undefined
  /** Collections finished this build. */
  #built = new Map<string, CollectionResult>()
  /** Collections currently building, so concurrent demands share one build. */
  #inFlight = new Map<string, Promise<CollectionResult>>()
  /** Collections in progress, and the collections in progress each waits for. */
  #waits = new Map<string, Set<string>>()
  #scanned = 0
  /** When the config and the content were last read, by the clock files are stamped with. */
  #configReadAt = 0
  #contentReadAt = 0
  /** How many records each file held when it was read, for one that is reused. */
  #recordsIn = new Map<string, number>()
  /** Absolute path -> collections whose documents asked to watch it. */
  #extraWatched = new Map<string, Set<string>>()
  /** Files declared by documents this build could not transform, with a collection. */
  #failedWatch = new Map<string, string>()
  /** Files holding a document whose transform failed or skipped it this build. */
  #unfinished = new Set<string>()
  /** Per-document reference and watch records, harvested after each transform. */
  #refsFor = new Map<string, { collection: string; id: string; digest: string }[]>()
  #watchFor = new Map<string, string[]>()
  /** What `ctx.emitFile()` wrote this build, and which document asked. */
  #emittedFiles = new Map<string, { by: string; digest: string }>()
  /**
   * Diagnostics each source produced when it was last processed, per
   * collection and keyed by file, so a reused source reports them again.
   */
  #sourceDiagnostics = new Map<string, Map<string, Diagnostic[]>>()
  /**
   * Loader records screened clean: the record object, with the credentials
   * and digest it was screened under. By object, because a loader's digest
   * need not be unique, and a record served from the remote cache is the
   * same object build after build.
   */
  #cleanRecords = new WeakMap<object, string>()
  /**
   * The drafts this build leaves out: ids, by source file, by collection.
   *
   * Kept between builds because a reused source is not read again: a data
   * file holding a draft beside published records would lose its draft from
   * the count on the second build. `#dropGoneDrafts` removes sources that no
   * longer exist.
   */
  #leftOut = new Map<string, Map<string, readonly string[]>>()
  /** Per-build memo of every validated document in a collection, for siblings(). */
  #validated = new Map<string, Promise<AnyDocument[]>>()
  #remote!: RemoteStore
  /** Records the loader produced this build, so siblings() can use them. */
  #loaded = new Map<string, LoadedRecord[]>()
  /** Paths the watcher reported this build; undefined means "discover". */
  #changedPaths: ReadonlySet<string> | undefined
  /** Collections to refetch regardless of their revalidate window. */
  #forced: ReadonlySet<string> | undefined
  #refreshContext: Record<string, unknown> | undefined
  #watchHandle: StartedWatch | undefined
  /** The same, from the moment it is asked for. */
  #watching: Promise<StartedWatch> | undefined
  /** Files afterBuild hooks wrote, which the watcher must not react to. */
  #hookOutputs = new Set<string>()
  /** `output.clean` has run; it runs before the first build only. */
  #cleaned = false
  /** Aborted on close; replaced per build so a closed builder can be reused. */
  #abort = new AbortController()
  /** Settles when the last build asked for so far has. */
  #turn: Promise<void> = Promise.resolve()
  #logger: Logger = {
    info: message => this.#emit({ type: 'log', level: 'info', message }),
    warn: message => this.#emit({ type: 'log', level: 'warn', message }),
    debug: message => this.#emit({ type: 'log', level: 'debug', message })
  }

  constructor(options: BuilderOptions = {}) {
    this.#options = options
  }

  /**
   * Late subscribers receive everything emitted so far, in order: before the
   * first build ends, every event; after it, the events since the latest
   * build began.
   */
  on(listener: Listener): () => void {
    for (const event of this.#buffer) listener(event)
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #emit(event: BuilderEvent): void {
    // A finished build's events are dropped when the next begins. Kept for
    // every build, each `build:end` holding a whole result, the buffer only
    // grew through a watch session, and a late subscriber was replayed every
    // build it had missed. What it needs is the latest, which still closes
    // the subscribe-after-build hole the buffer exists for.
    if (event.type === 'build:start' && this.#ended) this.#buffer = []
    if (event.type === 'build:end') this.#ended = true
    this.#buffer.push(event)
    for (const listener of this.#listeners) listener(event)
  }

  get config(): ResolvedConfig | undefined {
    return this.#config
  }

  async resolve(): Promise<ResolvedConfig> {
    this.#configReadAt = Date.now()
    const config = await resolveConfig(this.#options)
    this.#config = config
    this.#emit({ type: 'config:loaded', path: config.configPath })
    return config
  }

  /**
   * Cumulative wall clock per pipeline stage, surfaced by `--verbose`.
   *
   * Deliberately leaves only — config, read, load, parse, validate, transform,
   * emit. Timing an envelope *and* its contents produces a table where the
   * biggest number is an alias for several of the others, which reads as a
   * finding and is really an artefact.
   */
  readonly phases: Record<string, number> = {}

  // Promisable, not Promise: a parser is free to be synchronous, and the
  // timing wrapper must not be what forces it onto the microtask queue.
  #time<T>(phase: string, fn: () => T | Promise<T>): Promise<T> {
    const t = performance.now()
    return Promise.resolve(fn()).finally(() => {
      this.phases[phase] = (this.phases[phase] ?? 0) + (performance.now() - t)
    })
  }

  /**
   * Build once.
   *
   * Calls made while a build is running wait for it. They share everything
   * the builder holds, and it was all reset under the running build: a CMS
   * webhook arriving during a watch rebuild could empty its results half way
   * through, and remove the assets it had just registered.
   */
  async build(options: BuildOptions = {}): Promise<BuildResult> {
    return await this.#exclusive(() => this.#build(options))
  }

  #exclusive<T>(run: () => Promise<T>): Promise<T> {
    const mine = this.#turn.then(run)
    this.#turn = mine.then(
      () => undefined,
      () => undefined
    )
    return mine
  }

  async #build(options: BuildOptions): Promise<BuildResult> {
    const started = performance.now()
    this.#contentReadAt = Date.now()
    // Relative paths from the watcher are matched per collection, so store
    // them absolute and narrow later.
    this.#changedPaths = options.changed
    this.#forced = options.forceLoaders
    this.#refreshContext = options.refreshContext
    // A previous close() aborted the last signal; loaders in this build must
    // not inherit it.
    if (this.#abort.signal.aborted) this.#abort = new AbortController()
    for (const k of Object.keys(this.phases)) delete this.phases[k]
    this.#scanned = 0
    this.#assets.reset()
    this.#emittedFiles.clear()
    this.#failedWatch.clear()
    this.#unfinished.clear()
    this.#built.clear()
    this.#inFlight.clear()
    this.#waits.clear()
    this.#validated.clear()
    this.#loaded.clear()
    this.#emit({ type: 'build:start' })

    const config = this.#config ?? (await this.#time('config', () => this.resolve()))
    const diagnostics = new DiagnosticBag()

    const warn = (message: string): void => this.#logger.warn(message)
    this.#transformCache ??= new TransformCache(
      join(config.output.cacheDir, 'transforms'),
      config.configDigest,
      warn
    )
    this.#transformCache.reset()
    this.#remote ??= new RemoteStore(join(config.output.cacheDir, 'remote'), warn)

    // Once per builder, and never under `check`. `check` writes nothing, so
    // cleaning first only deleted the output a previous build left. A watch
    // rebuild reuses unchanged documents, whose transforms do not run again
    // to re-emit their `ctx.emitFile()` output, so cleaning before each
    // rebuild deleted every such file but the edited document's.
    if (config.output.clean && !config.dryRun && !this.#cleaned) {
      await cleanOutput(config)
      this.#cleaned = true
    }

    let documents = 0
    let cacheHits = 0
    let drafts = 0
    this.#emitStats ??= createEmitStats(config.dryRun)
    const stats: EmitStats = this.#emitStats

    // Build every collection, resolving cross-collection references on demand.
    // Declaration order is irrelevant: a transform asking for another
    // collection triggers that collection's build, so the effective order is
    // topological. content-collections instead mutates a shared array inside a
    // sequential loop, which is why reordering their config silently changes
    // what `documents()` returns (their issue #396).
    for (const name of Object.keys(config.collections)) {
      await this.#ensureBuilt(name, config, diagnostics, [])
    }

    for (const [name, collection] of Object.entries(config.collections)) {
      const result = this.#built.get(name)
      if (!result) continue
      documents += result.entries.length
      cacheHits += result.cacheHits
      drafts += config.drafts
        ? result.entries.filter(e => e.draft).length
        : this.#draftIds(name).length
      await this.#time('emit', () =>
        emitCollection({ collection, entries: result.entries, config, stats, diagnostics })
      )
    }

    // One copy pass at the end: a file referenced by fifty documents is read,
    // hashed and written exactly once.
    await this.#assets.flush(
      config.output.assets,
      join(config.output.cacheDir, 'assets.json'),
      config.dryRun
    )

    // Collections that disappeared from the config must not leave caches behind.
    const names = Object.keys(config.collections)
    await this.#transformCache?.pruneTo(names, config.dryRun)
    await this.#remote?.pruneTo(names, config.dryRun)
    await this.#transformCache?.flush(config.dryRun)
    await this.#remote?.flush(config.dryRun)

    await emitBarrel(config, stats)
    await emitTypes(config, stats)
    await emitJsonSchemas(config, stats)

    // Hooks see a finished build: every module written, every asset copied.
    // Not after a failed one — a search index over whichever documents
    // survived is wrong without saying so — and not under `check`, which
    // writes nothing.
    if (config.afterBuild.length > 0 && !config.dryRun && diagnostics.errors === 0) {
      await this.#time('afterBuild', () =>
        runAfterBuild({
          config,
          documents: name => this.documentsOf(name),
          nameOf: ref => {
            const name = collectionNameOf(ref)
            if (name === undefined || !config.collections[name]) {
              throw new UnknownCollectionError(name ?? '', Object.keys(config.collections))
            }
            return name
          },
          logger: this.#logger,
          written: this.#hookOutputs,
          diagnostics
        })
      )
    }

    for (const d of diagnostics.items) this.#emit({ type: 'diagnostic', diagnostic: d })

    const result: BuildResult = {
      collections: Object.keys(config.collections).length,
      documents,
      scanned: Math.max(this.#scanned, documents),
      errors: diagnostics.errors,
      warnings: diagnostics.warnings,
      drafts: { found: drafts, included: config.drafts },
      durationMs: performance.now() - started,
      cacheHits,
      diagnostics: diagnostics.items,
      phases: { ...this.phases }
    }
    // Files named by addWatchFile() only become known once a transform has run,
    // so the watched set is refreshed after every build rather than once.
    this.#collectExtraWatched()
    this.#watchHandle?.sync(config, this.#extraWatched.keys())

    this.#emit({ type: 'build:end', result })
    this.#changedPaths = undefined
    this.#forced = undefined
    this.#refreshContext = undefined
    return result
  }

  /**
   * Rebuild whenever content changes.
   *
   * Pass the host's watcher when one exists — Vite already runs one over the
   * project, and a second doubles the handles and the events. (The Nuxt
   * module passes none and gets its own.)
   */
  async watch(options: WatchOptions = {}): Promise<WatchHandle> {
    // Closed by its own `close()`, or by the signal.
    if (this.#watchHandle?.closed) this.#watching = this.#watchHandle = undefined
    // Kept while it starts, not once it has: two calls at the same time each
    // started a watcher, and `close()` knew of one. The other built on every
    // save from then on, and kept the process from ending.
    const watching = (this.#watching ??= this.#startWatching(options))
    try {
      return await watching
    } catch (error) {
      if (this.#watching === watching) this.#watching = undefined
      throw error
    }
  }

  async #startWatching(options: WatchOptions): Promise<StartedWatch> {
    const config = this.#config ?? (await this.#time('config', () => this.resolve()))
    const handle = (await startWatch(
      config,
      {
        logger: this.#logger,
        isOutput: path => this.#isHookOutput(path),
        rebuild: async (changed, reason) => {
          this.#emit({ type: 'watch:change', path: reason })
          // An external file names no document, so there is no per-document
          // hint to pass; full discovery lets the dependency check find who
          // depended on it. Nor does a collection's own folder.
          const current = this.#config ?? config
          const whole =
            this.#touchesWatched(changed) ||
            Object.values(current.collections).some(c => changed.has(c.directory ?? ''))
          return await this.build(whole ? {} : { changed: this.#toRelative(changed, current) })
        },
        // One turn for all of it: another build must not run between the new
        // config and the caches made for the old one being dropped.
        reload: () =>
          this.#exclusive(async () => {
            const previous = this.#config
            try {
              await this.resolve()
            } catch (error) {
              // Keep serving the last good output: a config saved mid-edit is
              // usually a syntax error that the next keystroke fixes.
              this.#config = previous
              // The mistake may be in a file the config only now imports.
              // Nobody was watching that one, so correcting it did nothing.
              if (previous) {
                const imports = await importsOf(previous.configPath)
                const configDeps = [...new Set([...previous.configDeps, ...imports])]
                this.#config = { ...previous, configDeps }
                this.#watchHandle?.sync(this.#config, this.#extraWatched.keys())
              }
              this.#logger.warn(
                `config reload failed, keeping the previous one: ${(error as Error).message}`
              )
              return undefined
            }
            this.#resetCaches()
            // A new collection brings a directory nobody was watching yet.
            // Before the build, which may throw: a reference cycle is mended
            // in those files.
            this.#watchHandle?.sync(this.#config!, this.#extraWatched.keys())
            return await this.#build({})
          })
      },
      options
    )) as StartedWatch
    this.#watchHandle = handle
    // A build that already ran knows which external files transforms asked to
    // watch; the handle was created from the config alone and does not.
    handle.sync(config, this.#extraWatched.keys())
    for (const path of await this.#changedSinceRead(config)) handle.notice(path)
    return handle
  }

  /**
   * What was saved after the last build had begun to read.
   *
   * A session builds once and then starts to watch, and a watcher reports
   * nothing from before it is ready. A page saved while the first build ran, a
   * matter of seconds on a large site, kept its old version until it was saved
   * again.
   */
  async #changedSinceRead(config: ResolvedConfig): Promise<string[]> {
    if (this.#contentReadAt === 0) return []
    const changed: string[] = []
    const check = (paths: readonly string[], since: number): Promise<unknown> =>
      mapLimit(paths, 64, async path => {
        const info = await stat(path).catch(() => undefined)
        if (!info) return
        // ctime too, because a file moved into place keeps its mtime. Deno and
        // some file systems count it in whole seconds, rounded down: any time
        // in that second is possible. A stamp is finer than the clock it is
        // compared with, by up to a millisecond.
        const { mtimeMs, ctimeMs } = info
        const latest = Math.max(mtimeMs, ctimeMs % 1_000 === 0 ? ctimeMs + 999 : ctimeMs)
        if (latest > since + 1) changed.push(path)
      })

    await check([config.configPath, ...config.configDeps], this.#configReadAt)
    await check([...this.#failedWatch.keys()], this.#contentReadAt)
    for (const collection of Object.values(config.collections)) {
      const { name, directory } = collection
      if (directory === undefined) continue
      const files = await matchFiles(collection).catch(() => [])
      await check(
        files.map(file => join(directory, file)),
        this.#contentReadAt
      )
      const present = new Set(files.map(toPosix))
      for (const file of this.#previous.get(name)?.keys() ?? []) {
        if (!present.has(file)) changed.push(join(directory, file))
      }
    }
    for (const entry of [...this.#cache.values()].flat()) {
      const deps = [...(entry.assetDeps ?? []), ...(entry.watchDeps ?? [])]
      if (deps.length > 0 && (await this.#assets.changed(deps))) {
        changed.push(...deps.map(dep => dep.path))
      }
    }
    return changed
  }

  /**
   * Refetch remote collections on demand.
   *
   * The entry point a CMS webhook calls: `context` reaches the loader as
   * `refreshContext`, so a handler can re-fetch one entry rather than the whole
   * collection. Astro has this and nothing else in this space does.
   */
  async refreshContent(options: RefreshOptions = {}): Promise<BuildResult> {
    return await this.#exclusive(async () => {
      const config = this.#config ?? (await this.resolve())
      const known = Object.keys(config.collections)
      // No list means every collection. It used to mean none: the build ran,
      // each loader was still inside its revalidate window, and a webhook
      // that asked for a refresh was answered with the content it had.
      const forced = new Set(options.loaders ?? known)
      for (const name of forced) {
        if (known.includes(name)) continue
        const guess = suggest(name, known)
        this.#logger.warn(
          `refreshContent: there is no collection "${name}"${guess ? `. Did you mean "${guess}"?` : ''}`
        )
      }
      return await this.#build({
        forceLoaders: forced,
        ...(options.context === undefined ? {} : { refreshContext: options.context })
      })
    })
  }

  /**
   * Documents the last build produced for a collection.
   *
   * For programmatic consumers — an Astro loader, a search-index script, a
   * test — that already hold the builder. Reading the emitted module back
   * through Node instead would make them depend on `contentmap` being
   * resolvable from the output directory, which is a needless constraint when
   * the data is right here.
   */
  documentsOf(collection: string): AnyDocument[] {
    const built = this.#built.get(collection) ?? { entries: this.#cache.get(collection) ?? [] }
    return built.entries.map(toDocument)
  }

  /**
   * A file an afterBuild hook wrote — or the temporary file it wrote first.
   *
   * The temporary file matters as much as the real one: it appears and
   * disappears on every write that changed anything, which is exactly the
   * write a loop is made of.
   */
  #isHookOutput(path: string): boolean {
    if (this.#hookOutputs.has(path)) return true
    const tmp = /\.\d+\.\d+\.tmp$/.exec(path)
    return tmp !== null && this.#hookOutputs.has(path.slice(0, tmp.index))
  }

  /** Names of the collections the last build produced. */
  collectionNames(): string[] {
    return [...this.#cache.keys()].sort()
  }

  async close(): Promise<void> {
    this.#abort.abort()
    const watching = this.#watching
    this.#watching = undefined
    // One that is still starting has nothing to close yet.
    const handle = await watching?.catch(() => undefined)
    await handle?.close()
    if (this.#watchHandle === handle) this.#watchHandle = undefined
  }

  /**
   * Hash the external files a transform declared.
   *
   * Reading them is the point: a path alone says nothing about whether the
   * content behind it moved.
   */
  async #digestWatched(
    paths: readonly string[] | undefined
  ): Promise<{ path: string; digest: string; mtimeMs: number; size: number }[] | undefined> {
    if (!paths || paths.length === 0) return undefined
    const unique = [...new Set(paths)].sort()
    const out = await mapLimit(unique, 16, async path => {
      try {
        const [buffer, info] = await Promise.all([withFdRetry(() => readFile(path)), stat(path)])
        return { path, digest: digestOf(buffer), mtimeMs: info.mtimeMs, size: info.size }
      } catch {
        // Missing is a state like any other: recording it means the file
        // appearing later counts as a change.
        // Missing has no size; recording 0 is consistent with the mtime.
        return { path, digest: 'missing', mtimeMs: 0, size: 0 }
      }
    })
    return out
  }

  /**
   * Gather every path a transform asked to watch, and who asked.
   *
   * Assets count too when watching the collection directories does not cover
   * them: outside every collection directory, or in a hidden folder the scan
   * skips (`content/.images/`). Replacing `../shared/logo.png` left the page
   * on the old fingerprint until something else rebuilt it. Assets the
   * directories cover are already seen, and listing them here would turn each
   * of their edits into a full rediscovery.
   */
  #collectExtraWatched(): void {
    this.#extraWatched.clear()
    const config = this.#config
    const unwatched = (path: string): boolean =>
      config === undefined || !coveredByCollections(path, config)
    for (const [name, entries] of this.#cache) {
      for (const entry of entries) {
        const assets = (entry.assetDeps ?? []).filter(dep => unwatched(dep.path))
        for (const { path } of [...(entry.watchDeps ?? []), ...assets]) {
          const owners = this.#extraWatched.get(path)
          if (owners) owners.add(name)
          else this.#extraWatched.set(path, new Set([name]))
        }
      }
    }
    for (const [path, name] of this.#failedWatch) {
      if (!unwatched(path)) continue
      const owners = this.#extraWatched.get(path)
      if (owners) owners.add(name)
      else this.#extraWatched.set(path, new Set([name]))
    }
  }

  /**
   * The transform failed or skipped the document, so no entry will carry what
   * it recorded. The files it declared are still watched: one of them is often
   * the reason, and mending it did nothing until the document was saved too.
   */
  #forgetFailed(collection: string, meta: DocumentMeta): void {
    const key = ownerKey(collection, meta)
    for (const path of this.#watchFor.get(key) ?? []) this.#failedWatch.set(path, collection)
    this.#refsFor.delete(key)
    this.#watchFor.delete(key)
  }

  /** Did the change touch a file some transform declared? */
  #touchesWatched(changed: ReadonlySet<string>): boolean {
    for (const path of changed) if (this.#extraWatched.has(path)) return true
    return false
  }

  /** A watcher reports absolute paths; collections match on relative ones. */
  #toRelative(changed: ReadonlySet<string>, config: ResolvedConfig): Set<string> {
    const out = new Set<string>()
    for (const absolute of changed) {
      for (const collection of Object.values(config.collections)) {
        if (!collection.directory) continue
        if (isWithin(collection.directory, absolute)) {
          out.add(relPosix(collection.directory, absolute))
        }
      }
    }
    return out
  }

  /** Everything derived from the config must go when the config does. */
  #resetCaches(): void {
    this.#cache.clear()
    this.#previous.clear()
    this.#sourceDiagnostics.clear()
    this.#leftOut.clear()
    this.#recordsIn.clear()
    this.#cleanRecords = new WeakMap()
    this.#emitStats = undefined
    this.#transformCache = undefined
    this.#remote = undefined as unknown as RemoteStore
  }

  /**
   * Build a collection, or await the build already in progress.
   *
   * `stack` is the chain of collections that demanded this one. Finding the
   * name already in that chain is a cycle. Finding it in flight means another
   * document asked first, and we wait, unless what is in flight is itself
   * waiting for us. The chain alone cannot show that: with A asking for B and
   * C at once, and B and C for each other, neither is in the other's chain,
   * both waited, and the build never ended.
   */
  async #ensureBuilt(
    name: string,
    config: ResolvedConfig,
    diagnostics: DiagnosticBag,
    stack: readonly string[]
  ): Promise<CollectionResult> {
    const done = this.#built.get(name)
    if (done) return done

    const position = stack.indexOf(name)
    if (position !== -1) {
      throw new ReferenceCycleError([...stack.slice(position), name])
    }

    const from = stack.at(-1)
    const inFlight = this.#inFlight.get(name)
    if (inFlight) {
      const back = from === undefined ? undefined : this.#pathOfWaits(name, from)
      if (from !== undefined && back) throw new ReferenceCycleError([from, ...back])
      this.#waitFor(from, name)
      return await inFlight
    }

    const collection = config.collections[name]
    if (!collection) throw new UnknownCollectionError(name, Object.keys(config.collections))

    this.#waitFor(from, name)
    const promise = this.#buildCollection(collection, config, diagnostics, [...stack, name])
    this.#inFlight.set(name, promise)
    try {
      const result = await promise
      this.#built.set(name, result)
      return result
    } finally {
      this.#inFlight.delete(name)
      this.#waits.delete(name)
      for (const targets of this.#waits.values()) targets.delete(name)
    }
  }

  #waitFor(from: string | undefined, name: string): void {
    if (from === undefined) return
    const targets = this.#waits.get(from)
    if (targets) targets.add(name)
    else this.#waits.set(from, new Set([name]))
  }

  /** The chain of waits leading from one collection to another, both included. */
  #pathOfWaits(from: string, to: string, seen = new Set<string>()): string[] | undefined {
    if (from === to) return [to]
    seen.add(from)
    for (const next of this.#waits.get(from) ?? []) {
      if (seen.has(next)) continue
      const rest = this.#pathOfWaits(next, to, seen)
      if (rest) return [from, ...rest]
    }
    return undefined
  }

  async #buildCollection(
    collection: ResolvedCollection,
    config: ResolvedConfig,
    diagnostics: DiagnosticBag,
    stack: readonly string[]
  ): Promise<CollectionResult> {
    if (collection.loader) {
      return await this.#buildFromLoader(collection, config, diagnostics, stack)
    }
    const cachedEntries = this.#cache.get(collection.name) ?? []

    // A document whose IMAGE changed is stale even though its own file did not.
    // Velite invalidates only the edited content file, so a rebuilt site keeps
    // serving fingerprinted URLs for bytes that no longer exist.
    const previous = await this.#dropAssetStale(
      this.#previous.get(collection.name),
      cachedEntries,
      config,
      diagnostics,
      stack,
      collection
    )
    const collected = await this.#time('read', () =>
      collectFiles(collection, config, {
        ...(previous === undefined ? {} : { previous }),
        ...(this.#changedPaths === undefined ? {} : { changed: this.#changedPaths })
      })
    )

    // Read failures are diagnostics, never silence. An fd-exhausted or
    // permission-denied build must be visible and must fail.
    for (const failure of collected.failures) {
      diagnostics.add({
        code: 'CM_READ',
        severity: 'error',
        message: failure.error.message,
        file: failure.relativePath,
        collection: collection.name,
        hint: 'The file matched the collection pattern but could not be read.'
      })
    }

    if (collected.files.length === 0 && collected.unchanged.length === 0) {
      diagnostics.add({
        code: 'CM_NO_MATCH',
        severity: 'warning',
        message: `No files matched in ${String(collection.directory)}`,
        collection: collection.name,
        hint: `Pattern: ${String(collection.include)}`
      })
    }

    const cached = cachedEntries
    const cacheHits = collected.unchanged.length

    // Before any document runs: one that names a draft deleted since was told
    // to publish it.
    this.#dropGoneDrafts(collection.name, [
      ...collected.files.map(f => f.relativePath),
      ...collected.unchanged
    ])

    const parsedGroups = await mapLimit(collected.files, config.concurrency, async file =>
      this.#processFile(file, collection, config, diagnostics, stack)
    )

    const fresh = parsedGroups.flat()
    this.#replayDiagnostics(
      collection.name,
      diagnostics,
      collected.files.map(f => f.relativePath),
      collected.unchanged
    )

    // Only files we did NOT re-read may reuse a cached entry. Keying on every
    // path we saw would resurrect stale data whenever an edited file stopped
    // validating — the document would vanish from `fresh`, and its previous
    // version would silently survive into the output.
    const reusable = new Set(collected.unchanged)
    const entries: StoreEntry[] = cached.filter(e => reusable.has(e.meta.filePath))
    for (const file of collected.unchanged) {
      this.#scanned += this.#recordsIn.get(refKey(collection.name, file)) ?? 0
    }

    // Reused documents never re-register their assets, so readopt them or the
    // copier will delete files the emitted HTML still points at. The same holds
    // for their transform-cache entries: a document that was not reprocessed
    // never calls ctx.cache(), so without this its entries look unused and get
    // recomputed on the next build.
    for (const entry of entries) {
      if (entry.assets?.length) this.#adopt(collection, entry, diagnostics)
      await this.#transformCache?.retain(collection.name, entry.id)
    }
    // One push per entry: spreading passes each as an argument, which
    // overflows the stack past ~125k documents.
    for (const entry of fresh) entries.push(entry)

    // ── duplicate identity ──────────────────────────────────────────────────
    // `a/index.md` and `a.md` both resolve to the id `a`. Emitting both would
    // have one module silently overwrite the other and leave a duplicate key in
    // the loader map — data loss reported as success.
    //
    // The first by path is kept. The first in `entries` is whichever was
    // reused, so an edit to one file turned the other into the document.
    const kept = new Map<string, StoreEntry>()
    const duplicates: StoreEntry[] = []
    for (const entry of entries) {
      const first = kept.get(entry.id)
      const wins = first === undefined || entry.meta.filePath < first.meta.filePath
      if (wins) kept.set(entry.id, entry)
      if (first !== undefined) duplicates.push(wins ? first : entry)
    }
    for (const entry of duplicates) {
      diagnostics.add({
        code: 'CM_DUPLICATE_ID',
        severity: 'error',
        message: `Duplicate document id "${entry.id}"`,
        file: entry.meta.filePath,
        collection: collection.name,
        documentId: entry.id,
        hint: `Already produced by "${kept.get(entry.id)!.meta.filePath}". Rename one, or narrow the collection's \`include\`.`
      })
    }
    const unique = [...kept.values()]

    // Stable by id so output is byte-reproducible, then the user's sort.
    unique.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    if (collection.sort) applySort(unique, collection.sort)

    if (collection.single && unique.length !== 1) {
      diagnostics.add({
        code: 'CM_SINGLETON',
        severity: 'error',
        message: `Collection "${collection.name}" is \`single\` but matched ${unique.length} documents`,
        collection: collection.name,
        hint:
          unique.length === 0
            ? this.#draftIds(collection.name).length > 0
              ? `Its document is a draft, ${DRAFTS_LEFT_OUT}`
              : `No file matched ${String(collection.include)} in ${String(collection.directory)}.`
            : `Matched: ${unique.map(e => e.meta.filePath).join(', ')}`
      })
    }

    const finalEntries = unique
    this.#cache.set(collection.name, finalEntries)
    // A failed document leaves no entry, so its file is read again. A data file
    // still had the entries of its other records: one whose reference was
    // missing stayed an error after the document it names had been added.
    const settled = finalEntries.filter(
      e => !this.#unfinished.has(refKey(collection.name, e.meta.filePath))
    )
    this.#previous.set(
      collection.name,
      new Map(
        settled.map(
          e => [e.meta.filePath, { mtimeMs: e.mtimeMs, size: e.size, digest: e.digest }] as const
        )
      )
    )
    return { entries: finalEntries, cacheHits }
  }

  /**
   * Run a collection's transform.
   *
   * Returns undefined when the document should be dropped — either the
   * transform called `skip()`, or it threw. A transform that throws is a
   * diagnostic naming the file, never an unhandled rejection: velite lets a
   * bad date escape as a bare `RangeError: Invalid time value` with no
   * filename at all.
   */
  #runTransform(
    collection: ResolvedCollection,
    validated: Record<string, unknown>,
    documentMeta: DocumentMeta,
    file: { relativePath: string; absolutePath: string; content: string; virtual?: boolean },
    body: string,
    diagnostics: DiagnosticBag,
    stack: readonly string[]
  ): Promise<Record<string, unknown> | undefined> {
    return this.#time('transform', () =>
      this.#runTransformInner(collection, validated, documentMeta, file, body, diagnostics, stack)
    )
  }

  async #runTransformInner(
    collection: ResolvedCollection,
    validated: Record<string, unknown>,
    documentMeta: DocumentMeta,
    file: { relativePath: string; absolutePath: string; content: string; virtual?: boolean },
    body: string,
    diagnostics: DiagnosticBag,
    stack: readonly string[]
  ): Promise<Record<string, unknown> | undefined> {
    // A loader's document has no file: its relative assets resolve from the
    // project root. `dirname("cms:home")` is ".", which meant the process's
    // cwd, so the image was found only when the build ran from the project.
    const base = file.virtual ? this.#config!.root : dirname(file.absolutePath)
    const services = this.#services(collection, documentMeta, diagnostics, stack)
    const assets = this.#assetContext(collection, documentMeta, base, services)
    const ctx = createTransformContext({
      meta: documentMeta,
      // The parser's body, NOT validated[BODY_FIELD]: a schema that does not
      // declare `content` has it stripped, which would leave ctx.body empty.
      body,
      path: file.absolutePath,
      // A loader's document has no file, and its `absolutePath` is the
      // identifier the loader gave it. Handing that to a transform expecting
      // something `stat`-able would be worse than handing it nothing.
      ...(file.virtual ? {} : { sourcePath: file.absolutePath }),
      renderer: this.#config?.renderer,
      logger: this.#logger,
      ...assets,
      services
    })

    try {
      const produced = await collection.transform!(validated, ctx)
      if (produced === null || typeof produced !== 'object' || Array.isArray(produced)) {
        diagnostics.add({
          code: 'CM_TRANSFORM',
          severity: 'error',
          message: `transform must return an object, got ${describeValue(produced)}`,
          file: file.relativePath,
          collection: collection.name,
          documentId: documentMeta.id
        })
        return undefined
      }
      return produced as Record<string, unknown>
    } catch (error) {
      // A cycle is a configuration problem, not a problem with one document.
      // Reporting it per-file would print the same structural error against
      // every document in both collections.
      if (error instanceof ReferenceCycleError) throw error
      if (isSkipSignal(error)) {
        diagnostics.add({
          code: 'CM_SKIPPED',
          severity: 'info',
          message: error.reason ?? 'skipped by transform',
          file: file.relativePath,
          collection: collection.name,
          documentId: documentMeta.id
        })
        return undefined
      }
      const err = error as Error & { hint?: string }
      diagnostics.add({
        code: 'CM_TRANSFORM',
        severity: 'error',
        message: err?.message ?? String(error),
        file: file.relativePath,
        collection: collection.name,
        documentId: documentMeta.id,
        ...(err?.hint === undefined ? {} : { hint: err.hint })
      })
      return undefined
    }
  }

  /**
   * Report again what a reused source reported when it was processed.
   *
   * A reused source skips parse, validation and transform, so its
   * diagnostics were never produced again: the second build of a dev session
   * dropped every warning, and a data file whose other records survived kept
   * a failed record out of the output while the build passed. Captured before
   * duplicate-id and singleton checks, which are recomputed every build.
   */
  #replayDiagnostics(
    collection: string,
    diagnostics: DiagnosticBag,
    processed: readonly string[],
    reused: readonly string[]
  ): void {
    const before = this.#sourceDiagnostics.get(collection)
    const next = new Map<string, Diagnostic[]>()
    for (const file of reused) {
      const kept = before?.get(file)
      if (!kept) continue
      for (const d of kept) diagnostics.add(d)
      next.set(file, kept)
    }
    const fresh = new Set(processed)
    for (const d of diagnostics.items) {
      if (d.collection !== collection || d.file === undefined || !fresh.has(d.file)) continue
      const list = next.get(d.file)
      if (list) list.push(d)
      else next.set(d.file, [d])
    }
    this.#sourceDiagnostics.set(collection, next)
  }

  /**
   * Remove documents whose referenced assets changed from the reuse set, so
   * they get re-read and re-processed like any other stale file.
   */
  /** Has anything this document depends on changed since it was built? */
  async #dependenciesChanged(
    entry: StoreEntry,
    collection: ResolvedCollection,
    config: ResolvedConfig,
    diagnostics: DiagnosticBag,
    stack: readonly string[]
  ): Promise<boolean> {
    if (entry.assetDeps?.length && (await this.#assets.changed(entry.assetDeps))) return true
    if (entry.watchDeps?.length && (await this.#assets.changed(entry.watchDeps))) return true
    if (entry.refDeps?.length) {
      return await this.#referencesChanged(entry.refDeps, config, diagnostics, stack, collection)
    }
    return false
  }

  async #dropAssetStale(
    previous: Map<string, PreviousState> | undefined,
    cached: readonly StoreEntry[],
    config: ResolvedConfig,
    diagnostics: DiagnosticBag,
    stack: readonly string[],
    collection: ResolvedCollection
  ): Promise<Map<string, PreviousState> | undefined> {
    if (!previous) return previous
    let next: Map<string, PreviousState> | undefined

    for (const entry of cached) {
      if (await this.#dependenciesChanged(entry, collection, config, diagnostics, stack)) {
        next ??= new Map(previous)
        next.delete(entry.meta.filePath)
      }
    }
    return next ?? previous
  }

  /**
   * Has a document this one embedded changed?
   *
   * Editing an author has to refresh every post that embedded them. Contentlayer
   * carries the opposite behaviour as a known gap — `// TODO take care of case
   * where embedded document was updated in the meantime`.
   */
  async #referencesChanged(
    refs: readonly { collection: string; id: string; digest: string }[],
    config: ResolvedConfig,
    diagnostics: DiagnosticBag,
    stack: readonly string[],
    self: ResolvedCollection
  ): Promise<boolean> {
    for (const ref of refs) {
      // A collection that no longer exists means the reference is gone too.
      const definition = config.collections[ref.collection]
      if (!definition) return true

      // A dependency on this collection itself comes from siblings(), and is
      // answered from the validated form rather than by building the
      // collection — which is exactly what we are deciding how to do.
      if (ref.collection === self.name) {
        const all = await this.#validatedDocuments(self, config, diagnostics)
        if (ref.id === '*') {
          if (collectionDigest(all) !== ref.digest) return true
          continue
        }
        // A reference() or resolve() into its own collection.
        const own = byId(all).get(ref.id)
        if (refChanged(ref.digest, own, selfDigest)) return true
        continue
      }

      // It is waiting for this collection, so asking for it now would wait
      // forever. Processed again instead: the transform asks for it if it
      // still needs it, and that is what reports a cycle.
      if (stack.includes(ref.collection) || this.#pathOfWaits(ref.collection, self.name)) {
        return true
      }
      const target = await this.#ensureBuilt(ref.collection, config, diagnostics, stack)
      if (ref.id === '*') {
        if (entriesDigest(target.entries) !== ref.digest) return true
        continue
      }
      // A bare reference() depends on the document being there, not on what
      // it says. Compared as an embedded one is, `exists` matched no digest
      // at all, and every document holding a reference was built again each
      // time.
      const found = entryIndex(target.entries).get(ref.id)
      if (refChanged(ref.digest, found, entry => entry.emitKey)) return true
    }
    return false
  }

  /**
   * Build a collection from a loader rather than from files.
   *
   * The shape mirrors the file path deliberately: records are validated,
   * transformed and cached the same way, so a remote collection is a first
   * class citizen rather than a bolt-on. What differs is identity — a record
   * has no path, so the loader must supply an id — and change detection, which
   * uses the record digest the loader reports.
   */
  async #buildFromLoader(
    collection: ResolvedCollection,
    config: ResolvedConfig,
    diagnostics: DiagnosticBag,
    stack: readonly string[]
  ): Promise<CollectionResult> {
    const loader = collection.loader!
    await this.#remote.load(collection.name)

    // Credentials the loader declares: what it sends is what must not come back.
    const sent: string[] = []
    const context: LoaderContext = {
      collection: collection.name,
      meta: this.#remote.metaStore(collection.name),
      // Redacted, as a loader's error is below. A loader that logs the URL it
      // is about to fetch would print the key in its query into the CI log.
      logger: redacting(this.#logger, sent),
      config,
      signal: this.#abort.signal,
      frozen: config.frozen,
      forced: this.#forced?.has(collection.name) ?? false,
      ...(this.#refreshContext === undefined ? {} : { refreshContext: this.#refreshContext }),
      digest: input => digestOf(input),
      snapshot: () => this.#remote.snapshot(collection.name),
      save: records => this.#remote.save(collection.name, records),
      secret: value => {
        if (typeof value === 'string') sent.push(value)
      }
    }

    let loaded
    try {
      loaded = await this.#time('load', () => Promise.resolve(loader.load(context)))
    } catch (error) {
      const err = error as Error & { hint?: string }
      diagnostics.add({
        code: 'CM_LOADER',
        severity: 'error',
        // Redacted: a failing request must not print a token into CI logs.
        message: redactSecrets(err.message ?? String(error), sent),
        collection: collection.name,
        ...(err.hint === undefined ? {} : { hint: redactSecrets(err.hint, sent) })
      })
      return { entries: [], cacheHits: 0 }
    }

    // `load: () => [...]` is the easy mistake, and a plain JavaScript config
    // has no types to catch it: the whole build died on "records is not
    // iterable", naming no collection.
    if (!Array.isArray((loaded as { records?: unknown } | undefined)?.records)) {
      const got: unknown = loaded
      diagnostics.add({
        code: 'CM_LOADER',
        severity: 'error',
        message: `Loader "${loader.name}" must return an object with \`records\`, got ${describeValue(got)}`,
        collection: collection.name,
        hint: 'Return `{ records: [{ id, data, digest }], fromCache: false }`.'
      })
      return { entries: [], cacheHits: 0 }
    }

    // Before anything is emitted or persisted, and under `check` as well.
    this.#screenLoaded(collection, loaded.records, sent, config, diagnostics)

    // Ids key everything downstream as strings. CMS ids are often numbers, and
    // `id: r => r.id` passed one straight through: the build died on
    // `record.id.split is not a function`, naming no collection. A number is
    // used as its string; anything else is the loader's error, per record.
    const records: LoadedRecord[] = []
    loaded.records.forEach((record, index) => {
      const id: unknown = (record as LoadedRecord | null | undefined)?.id
      const valid =
        typeof id === 'number' ? Number.isFinite(id) : typeof id === 'string' && id !== ''
      if (valid) {
        // Without a digest nothing could tell an edited record from the one
        // before it. Its content is what a digest stands for.
        const digest: unknown = record.digest
        const known = typeof digest === 'string' && digest !== ''
        records.push(
          known && typeof id === 'string'
            ? record
            : {
                ...record,
                id: String(id),
                digest: known ? digest : digestOf(stableStringify([record.data, record.body]))
              }
        )
      } else {
        diagnostics.add({
          code: 'CM_LOADER',
          severity: 'error',
          message: `Record ${index} from loader "${loader.name}" has id ${typeof id === 'string' ? '""' : describeValue(id)}; an id must be a non-empty string or a number`,
          collection: collection.name,
          hint: "Check the loader's `id` function: it must return a value every record has."
        })
      }
    })
    loaded = { ...loaded, records }
    this.#loaded.set(collection.name, loaded.records)

    const cached = this.#cache.get(collection.name) ?? []
    const previousDigests = new Map(cached.map(e => [e.id, e.digest] as const))
    const reusable = new Map(cached.map(e => [e.id, e] as const))

    const entries: StoreEntry[] = []
    let cacheHits = 0
    const seen = new Map<string, number>()
    const processed: string[] = []
    const reusedSources: string[] = []

    this.#dropGoneDrafts(
      collection.name,
      loaded.records.map(record => metaForRecord(record, collection).filePath)
    )

    // Validating and transforming records is CPU-bound, exactly like the file
    // path. How many requests a loader makes is the loader's own business.
    const results = await mapLimit(loaded.records, config.concurrency, async record => {
      this.#scanned += 1

      const duplicate = seen.get(record.id)
      if (duplicate !== undefined) {
        diagnostics.add({
          code: 'CM_DUPLICATE_ID',
          severity: 'error',
          message: `Duplicate record id "${record.id}" from loader "${loader.name}"`,
          collection: collection.name,
          documentId: record.id,
          hint: "Ids must be unique within a collection. Check the loader's `id` function."
        })
        return undefined
      }
      seen.set(record.id, 1)

      const unchanged = previousDigests.get(record.id) === record.digest
      const prior = reusable.get(record.id)
      // The record being unchanged is necessary but not sufficient: it may
      // embed a document or reference an image that moved underneath it. The
      // file path learned this the hard way; the loader path gets it for free
      // by sharing the same check.
      if (
        unchanged &&
        prior &&
        !(await this.#dependenciesChanged(prior, collection, config, diagnostics, stack))
      ) {
        cacheHits += 1
        reusedSources.push(prior.meta.filePath)
        await this.#transformCache?.retain(collection.name, record.id)
        // Reused documents never re-register their assets, so readopt them or
        // the copier removes files the emitted output still points at.
        if (prior.assets?.length) this.#adopt(collection, prior, diagnostics)
        return prior
      }

      processed.push(metaForRecord(record, collection).filePath)
      return await this.#processRecord(record, collection, config, diagnostics, stack)
    })
    this.#replayDiagnostics(collection.name, diagnostics, processed, reusedSources)

    for (const entry of results) if (entry) entries.push(entry)
    entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    if (collection.sort) applySort(entries, collection.sort)

    if (collection.single && entries.length !== 1) {
      diagnostics.add({
        code: 'CM_SINGLETON',
        severity: 'error',
        message: `Collection "${collection.name}" is \`single\` but the loader produced ${entries.length} records`,
        collection: collection.name,
        ...(entries.length === 0 && this.#draftIds(collection.name).length > 0
          ? { hint: `Its document is a draft, ${DRAFTS_LEFT_OUT}` }
          : {})
      })
    }

    this.#cache.set(collection.name, entries)
    return { entries, cacheHits }
  }

  /**
   * Screen what a loader produced for credentials.
   *
   * The records, which are written into the output, and whatever the remote
   * cache is about to persist. A value the build knows is secret throws
   * SecretLeakError, aborting the build before either is written. A string
   * that only has a credential's shape is handled by `onSecretPattern`: a
   * warning per record by default. It threw from the cache flush before, after
   * the output was written, and only under `build`: `check` never screened,
   * and API documentation saying `Bearer YOUR_API_TOKEN` failed every build.
   *
   * A record found clean is not screened again while it is the same object
   * with the same digest and the loader's credentials are unchanged, so a
   * watch rebuild served from the remote cache costs nothing here.
   */
  #screenLoaded(
    collection: ResolvedCollection,
    records: readonly LoadedRecord[],
    sent: readonly string[],
    config: ResolvedConfig,
    diagnostics: DiagnosticBag
  ): void {
    const policy = config.onSecretPattern
    const known = sent.length === 0 ? '' : cacheKeyOf([...sent].sort())
    const seen = new Set<object>()
    // The shapes in the record being screened, collected by onPattern.
    const hits: { path: string; reason: string }[] = []
    const screen = screener({
      known: sent,
      ...(policy === 'fail'
        ? {}
        : { onPattern: (path, reason) => void hits.push({ path, reason }) })
    })
    for (const record of records) {
      if (record === null || typeof record !== 'object') continue
      seen.add(record)
      const id = String((record as { id?: unknown }).id)
      const memo = `${known}\0${String(record.digest)}`
      if (this.#cleanRecords.get(record) === memo) continue
      hits.length = 0
      screen(record, `collection "${collection.name}", record "${id}"`)
      const hit = hits[0]
      if (hit === undefined || policy === 'ignore') {
        this.#cleanRecords.set(record, memo)
        continue
      }
      const field = hit.path.replace(/^\$\.(?:data\.)?/, '')
      diagnostics.add({
        code: 'CM_SECRET_PATTERN',
        severity: 'warning',
        message: `Record "${id}" has a value that ${hit.reason}, in \`${field}\``,
        collection: collection.name,
        documentId: id,
        field,
        hint: "It is written to the output and the remote cache as it is. Prose about a token format, such as `Bearer YOUR_API_TOKEN`, is safe: set `onSecretPattern: 'ignore'` to stop this warning. A real credential has to be removed at the source."
      })
    }

    // What the cache adds beyond those records: its meta, and anything the
    // loader saved without returning it. A shape there is not worth a
    // warning of its own, but a known value is still a leak.
    const pending = this.#remote.unflushed(collection.name)
    if (pending === undefined) return
    const extra = {
      meta: pending.meta,
      records: pending.records.filter(r => !seen.has(r))
    }
    screener({
      known: sent,
      ...(policy === 'fail' ? {} : { onPattern: () => undefined })
    })(extra, `remote cache for collection "${collection.name}"`)
    this.#remote.screened(collection.name)
  }

  /**
   * Readopt a reused document's assets.
   *
   * A hashless `assetsName` can hand one of its names to another file this
   * build; reported against the reused document, as a cold build reports it
   * against whichever document registered second.
   */
  #adopt(collection: ResolvedCollection, entry: StoreEntry, diagnostics: DiagnosticBag): void {
    try {
      this.#assets.adopt(ownerKey(collection.name, entry.meta), entry.assets ?? [], entry.assetDeps)
    } catch (error) {
      if (!(error instanceof AssetNameCollisionError)) throw error
      diagnostics.add({
        code: 'CM_TRANSFORM',
        severity: 'error',
        message: error.message,
        file: entry.meta.filePath,
        collection: collection.name,
        documentId: entry.id,
        hint: error.hint
      })
    }
  }

  /** Validate and transform one loader record. */
  async #processRecord(
    record: LoadedRecord,
    collection: ResolvedCollection,
    config: ResolvedConfig,
    diagnostics: DiagnosticBag,
    stack: readonly string[]
  ): Promise<StoreEntry | undefined> {
    const meta = metaForRecord(record, collection)
    const source = meta.filePath

    // A copy, all the way down. A validator that passes data through, such as
    // `z.looseObject()`, hands the transform the loader's own arrays, and one
    // pushed to there was saved in the remote cache: the next build read it
    // back and pushed again.
    const raw: Record<string, unknown> = copyPlain({ ...record.data })
    let injectedBody: string | undefined
    if (record.body !== undefined && !(BODY_FIELD in raw)) {
      raw[BODY_FIELD] = record.body
      injectedBody = BODY_FIELD
    }

    const policy = config.onValidationError
    const result = await this.#time('validate', () =>
      validateWithBody(collection.schema, raw, injectedBody)
    )
    const draft = this.#isDraft(collection, result, raw, meta, diagnostics)
    const leaveOut = draft === true && !config.drafts
    this.#recordDrafts(collection.name, source, leaveOut ? [record.id] : [])
    if (draft === undefined) return undefined
    if (leaveOut) {
      await this.#transformCache?.retain(collection.name, record.id)
      return undefined
    }
    if (!result.ok) {
      if (policy !== 'ignore') {
        for (const issue of result.issues) {
          diagnostics.add({
            code: 'CM_VALIDATION',
            severity: policy === 'fail' ? 'error' : 'warning',
            message: issue.message,
            file: source,
            ...(issue.path === undefined ? {} : { field: issue.path }),
            collection: collection.name,
            documentId: record.id,
            ...hintFor(issue.path, Object.keys(raw))
          })
        }
      }
      if (policy !== 'warn') return undefined
    } else {
      reportUnknownFields(raw, result.value, injectedBody, {
        file: source,
        source: '',
        schema: collection.schema,
        collection: collection.name,
        documentId: record.id,
        policy: config.onUnknownField,
        diagnostics
      })
    }

    let data: Record<string, unknown> = result.ok ? result.value : raw
    if (collection.transform) {
      const transformed = await this.#runTransform(
        collection,
        data,
        meta,
        { relativePath: source, absolutePath: source, content: '', virtual: true },
        record.body ?? '',
        diagnostics,
        stack
      )
      if (transformed === undefined) {
        this.#forgetFailed(collection.name, meta)
        return undefined
      }
      data = transformed
    } else if (!isRecord(data)) {
      diagnostics.add(notADocument(data, meta, collection))
      return undefined
    }

    const ownerId = ownerKey(collection.name, meta)
    const owned = this.#assets.ownedBy(ownerId)
    const assetDeps = owned.length === 0 ? undefined : this.#assets.dependencies(ownerId)
    const refDeps = dedupeRefs(this.#refsFor.get(ownerId))
    // Recorded exactly as the file path records them. Dropping them meant an
    // unchanged record was reused however its declared file changed.
    const watchDeps = await this.#digestWatched(this.#watchFor.get(ownerId))
    this.#refsFor.delete(ownerId)
    this.#watchFor.delete(ownerId)

    return {
      id: record.id,
      collection: collection.name,
      digest: record.digest,
      emitKey: emitKeyOf(meta, assetDeps, refDeps, watchDeps),
      data,
      meta,
      mtimeMs: 0,
      ...(draft ? { draft } : {}),
      // Loader-backed: no file on disk, so the mtime/size prefilter never
      // applies. Freshness comes from the loader's own digest.
      size: 0,
      ...(assetDeps === undefined ? {} : { assets: owned, assetDeps }),
      ...(refDeps === undefined ? {} : { refDeps }),
      ...(watchDeps === undefined ? {} : { watchDeps })
    }
  }

  /**
   * Every document in a collection as the schema validated it, before any
   * transform ran.
   *
   * This is what makes sibling access possible. A transform cannot read its own
   * collection's transformed output — the collection would depend on itself —
   * but the validated form is well defined and non-circular. Computed by
   * re-reading the collection independently of the incremental path, because
   * cached entries only retain their POST-transform data. Without
   * `_meta.digest`, which never leaves the build.
   */
  #validatedDocuments(
    collection: ResolvedCollection,
    config: ResolvedConfig,
    diagnostics: DiagnosticBag
  ): Promise<AnyDocument[]> {
    const existing = this.#validated.get(collection.name)
    if (existing) return existing

    const promise = (async () => {
      if (collection.loader) {
        // A loader-backed collection has no files to re-read, and the built
        // entries do not exist yet while its own transforms are running —
        // reading them would silently return an empty list. Validate the
        // records the loader already produced instead.
        const records = this.#loaded.get(collection.name) ?? []
        const docs = await mapLimit(records, config.concurrency, async record => {
          const raw: Record<string, unknown> = copyPlain({ ...record.data })
          let injectedBody: string | undefined
          if (record.body !== undefined && !(BODY_FIELD in raw)) {
            raw[BODY_FIELD] = record.body
            injectedBody = BODY_FIELD
          }
          const result = await this.#time('validate', () =>
            validateWithBody(collection.schema, raw, injectedBody)
          )
          if (!result.ok) return undefined
          const meta = metaForRecord(record, collection)
          // Not reported here: the record itself is processed too, and is.
          const draft = this.#isDraft(collection, result, raw, meta)
          if (draft === undefined) return undefined
          if (draft && !config.drafts) {
            this.#recordDrafts(collection.name, meta.filePath, [record.id])
            return undefined
          }
          return withoutDigest({ ...result.value, _meta: meta } as AnyDocument)
        })
        return docs
          .filter((d): d is AnyDocument => d !== undefined)
          .sort((a, b) => (a._meta.id < b._meta.id ? -1 : a._meta.id > b._meta.id ? 1 : 0))
      }
      const collected = await collectFiles(collection, config, {})
      const groups = await mapLimit(collected.files, config.concurrency, async file =>
        this.#parseFile(file, collection, config, diagnostics, false)
      )
      return groups
        .flat()
        .map(p => withoutDigest({ ...p.validated, _meta: p.meta } as AnyDocument))
        .sort((a, b) => (a._meta.id < b._meta.id ? -1 : a._meta.id > b._meta.id ? 1 : 0))
    })()
    this.#validated.set(collection.name, promise)
    return promise
  }

  /**
   * Relations, caching and file emission for one document.
   */
  #services(
    collection: ResolvedCollection,
    documentMeta: DocumentMeta,
    diagnostics: DiagnosticBag,
    stack: readonly string[]
  ): ContextServices {
    const config = this.#config!
    const refs: { collection: string; id: string; digest: string }[] = []
    const watchFiles: string[] = []
    this.#refsFor.set(ownerKey(collection.name, documentMeta), refs)
    this.#watchFor.set(ownerKey(collection.name, documentMeta), watchFiles)

    const targetOf = async (
      ref: CollectionRef
    ): Promise<{ name: string; result: CollectionResult }> => {
      const name = collectionNameOf(ref) ?? ''
      if (!name || !config.collections[name]) {
        throw new UnknownCollectionError(String(name), Object.keys(config.collections))
      }
      return { name, result: await this.#ensureBuilt(name, config, diagnostics, stack) }
    }

    const lookup = async (
      ref: CollectionRef,
      id: string,
      /** Embedding copies content, so the referrer depends on it. A bare
       *  reference keeps only the id, so it depends on existence alone —
       *  tracking content there would rebuild every referrer on any edit to the
       *  target, which is the cost `reference()` exists to avoid. */
      mode: 'embed' | 'exists' = 'embed'
    ): Promise<AnyDocument> => {
      // A page naming its parent page asks for its own collection, which is
      // in the stack, so building it is a cycle with itself. Answer from the
      // schema-validated form instead, exactly as siblings() does.
      if (collectionNameOf(ref) === collection.name) {
        const all = await this.#validatedDocuments(collection, config, diagnostics)
        const own = byId(all).get(id)
        if (!own) {
          refs.push({ collection: collection.name, id, digest: 'missing' })
          throw new MissingReferenceError(
            collection.name,
            id,
            all.map(d => d._meta.id),
            this.#draftIds(collection.name)
          )
        }
        refs.push({
          collection: collection.name,
          id,
          digest: mode === 'embed' ? selfDigest(own) : 'exists'
        })
        return own
      }
      const { name, result } = await targetOf(ref)
      const found = entryIndex(result.entries).get(id)
      if (!found) {
        // For a transform that catches this and goes on without the document:
        // adding it is a change to that one as well.
        refs.push({ collection: name, id, digest: 'missing' })
        // Existence is checked for scalars AND lists. Contentlayer validates
        // only the scalar case and ships `// TODO also check for references in
        // lists`, so a broken list reference passes silently.
        throw new MissingReferenceError(
          name,
          id,
          result.entries.map(e => e.id),
          this.#draftIds(name)
        )
      }
      refs.push({ collection: name, id, digest: mode === 'embed' ? found.emitKey : 'exists' })
      return toDocument(found)
    }

    return {
      siblings: async () => {
        const all = await this.#validatedDocuments(collection, config, diagnostics)
        // The whole collection is a dependency: adding or removing any document
        // changes what every other one sees.
        refs.push({
          collection: collection.name,
          id: '*',
          digest: collectionDigest(all)
        })
        return all.filter(d => d._meta.id !== documentMeta.id)
      },
      documents: async ref => {
        const requested = collectionNameOf(ref) ?? ''
        if (requested === collection.name) {
          throw new SelfReferenceError(collection.name)
        }
        const { name, result } = await targetOf(ref)
        // Depend on the whole collection, so adding or removing a document in
        // it invalidates this one.
        refs.push({
          collection: name,
          id: '*',
          digest: entriesDigest(result.entries)
        })
        return result.entries.map(toDocument)
      },
      resolve: async (ref, id) => await lookup(ref, id),
      resolveMany: async (ref, ids) => {
        const settled = await Promise.allSettled(ids.map(id => lookup(ref, id)))
        const rejected = settled.filter(r => r.status === 'rejected') as PromiseRejectedResult[]

        // A cycle or an unknown collection is not a missing id; repackaging it
        // would report a structural problem as a typo.
        const other = rejected.find(r => !(r.reason instanceof MissingReferenceError))
        if (other) throw other.reason

        if (rejected.length > 0) {
          // Report every missing id, not just the first: fixing them one build
          // at a time is miserable on a large corpus.
          const missing = settled
            .map((r, i) => (r.status === 'rejected' ? ids[i] : undefined))
            .filter((v): v is string => v !== undefined)
          const err = rejected[0]!.reason as MissingReferenceError
          throw new MissingReferenceError(
            err.collection,
            missing.join('", "'),
            err.known,
            this.#draftIds(err.collection)
          )
        }
        return settled.map(r => (r as PromiseFulfilledResult<AnyDocument>).value)
      },
      reference: async (ref, id) => {
        await lookup(ref, id, 'exists')
        return id
      },
      cache: (input, fn, options) =>
        this.#transformCache!.through(collection.name, documentMeta.id, input, fn, options?.key),
      emitFile: async (name, content) => {
        const files = join(config.output.dir, 'files')
        const target = join(files, name)
        // `join` keeps `..` segments, so `../../../x` wrote wherever it
        // pointed: outside the output, outside the project.
        if (target === files || !isWithin(files, target)) {
          throw new EmitOutsideError(name, files)
        }
        // Documents are built side by side, so of two that write one name,
        // either may be last: the file could differ from build to build.
        const digest = digestOf(content)
        const by = `"${documentMeta.id}" in ${collection.name}`
        const other = this.#emittedFiles.get(target)
        if (other !== undefined && other.by !== by && other.digest !== digest) {
          this.#logger.warn(
            `ctx.emitFile("${name}") is written by both ${other.by} and ${by}, with different content. Only one of them is kept: put the document's id in the name.`
          )
        }
        this.#emittedFiles.set(target, { by, digest })
        if (!config.dryRun) {
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, content)
        }
        // Relative, because a transform often stores it: an absolute path put
        // the build machine's directories into the output, and made two
        // checkouts of one project disagree.
        return relPosix(config.root, target)
      },
      addWatchFile: path => {
        watchFiles.push(resolve(directoryOf(documentMeta, collection, config), path))
      }
    }
  }

  /**
   * Asset handling scoped to one document.
   *
   * Relative references resolve against the REFERRING FILE, not the collection
   * root, because that is how an author reads their own markdown.
   */
  #assetContext(
    collection: ResolvedCollection,
    documentMeta: DocumentMeta,
    /** The directory a relative URL resolves against. */
    base: string,
    services: ContextServices
  ): {
    resolveAsset: (
      url: string
    ) => Promise<{ src: string; sourcePath: string; size: number } | undefined>
    resolveImage?: (url: string) => Promise<Image | undefined>
    compileMdx?: (input: RenderInput, options?: unknown) => Promisable<string>
    mdxToHtml?: (input: RenderInput) => Promisable<string | undefined>
    rewrite: (html: string) => Promise<string>
  } {
    const config = this.#config!
    const mdxCompiler = config.mdx
    const ownerId = ownerKey(collection.name, documentMeta)

    const register = async (url: string, what: 'Asset' | 'Image' = 'Asset') => {
      const { path: rawPath, suffix } = splitUrl(url)
      if (!isRelativeUrl(rawPath)) return undefined
      const ext = extname(rawPath).toLowerCase()
      // The allowlist is what keeps `[see](./other.md)` from being read as an
      // asset, failing, and taking the whole document with it.
      if (!config.assetExtensions.includes(ext)) return undefined

      // A malformed percent-escape is not an asset reference; leaving the URL
      // alone beats failing the document over it.
      const decoded = decodePath(rawPath)
      if (decoded === undefined) return undefined

      const sourcePath = resolve(base, decoded)
      // Content must not reach outside the project. `../../../etc/x.png` would
      // otherwise copy a file the author never intended to publish into the
      // public output directory. A collection's own directory counts as inside
      // even when it sits above the root, as `../../content` does for an app in
      // a monorepo: the images beside those posts are content too.
      if (
        !isWithin(config.root, sourcePath) &&
        !Object.values(config.collections).some(
          c => c.directory !== undefined && isWithin(c.directory, sourcePath)
        )
      ) {
        throw new OutsideRootError(url, sourcePath)
      }

      try {
        return await this.#assets.register({
          sourcePath,
          template: config.output.assetsName,
          base: config.output.assetsBase,
          suffix,
          ownerId
        })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        // The document depends on the file not being there: adding it is what
        // the author does next, and nothing was waiting for it.
        services.addWatchFile(sourcePath)
        throw new MissingAssetError(what, url, relPosix(config.root, sourcePath))
      }
    }

    const measure = async (url: string): Promise<Image | undefined> =>
      (await measured(url, true))?.image

    const measured = async (
      url: string,
      withPlaceholder: boolean
    ): Promise<{ image: Image; sourcePath: string } | undefined> => {
      const registered = await register(url, 'Image')
      if (!registered) return undefined
      const { sourcePath } = registered
      const processor = config.images
      const size = processor ? await processor.measure(registered.buffer, sourcePath) : undefined
      const image = {
        src: registered.src,
        size: registered.size,
        width: size?.width ?? 0,
        height: size?.height ?? 0,
        format: size?.format ?? extname(sourcePath).slice(1),
        aspectRatio: size && size.height > 0 ? size.width / size.height : 0
      }
      if (!withPlaceholder || !processor?.placeholder || !size) return { image, sourcePath }
      const placeholder = await processor.placeholder(registered.buffer, sourcePath)
      return placeholder
        ? {
            image: { ...image, placeholder: placeholder.dataUri, color: placeholder.color },
            sourcePath
          }
        : { image, sourcePath }
    }

    /** What a URL in a body becomes, for `ctx.markdown()` and `ctx.mdx()`. */
    const rewriteUrl = async (url: string): Promise<ResolvedAsset | undefined> => {
      try {
        const ext = extname(splitUrl(url).path).toLowerCase()
        if (isImageExtension(ext) && config.images) {
          // An `<img>` in a body gets its size and no more, and making
          // a placeholder means decoding the whole image.
          const found = await measured(url, false)
          if (!found) return undefined
          const { src, width, height } = found.image
          return {
            src,
            sourcePath: found.sourcePath,
            ...(width > 0 ? { width, height } : {})
          }
        }
        const registered = await register(url)
        return registered ? { src: registered.src, sourcePath: registered.sourcePath } : undefined
      } catch (error) {
        if (error instanceof OutsideRootError) {
          this.#logger.warn(
            `${documentMeta.filePath}: ignoring "${error.url}" — outside the project root`
          )
          return undefined
        }
        throw error
      }
    }

    return {
      resolveAsset: async url => {
        const registered = await register(url)
        return registered
          ? { src: registered.src, sourcePath: registered.sourcePath, size: registered.size }
          : undefined
      },
      // Absent without an image processor, so ctx.image() raises the
      // documented MissingImageProcessorError instead of returning a 0x0
      // image that ships as `width="0" height="0"`.
      ...(config.images === undefined ? {} : { resolveImage: measure }),
      // Undefined when no compiler is configured, which is what makes ctx.mdx()
      // reject with a hint rather than silently return nothing.
      // Captured, so the callback needs no non-null assertion to restate what
      // the guard above already established.
      ...(mdxCompiler === undefined
        ? {}
        : {
            compileMdx: (input: RenderInput, options?: unknown) =>
              mdxCompiler.compile(input, options, {
                addWatchFile: services.addWatchFile,
                resolveAsset: rewriteUrl
              }),
            mdxToHtml: (input: RenderInput) => mdxCompiler.toHtml?.(input)
          }),
      rewrite: async html => {
        const result = await rewriteHtml(html, { resolve: rewriteUrl })
        return result.html
      }
    }
  }

  /**
   * Parse and validate one file. No transform runs here.
   *
   * Split out so the validated form of a whole collection can be produced
   * without executing transforms, which is what `siblings()` needs.
   */
  async #parseFile(
    file: SourceFile,
    collection: ResolvedCollection,
    config: ResolvedConfig,
    diagnostics: DiagnosticBag,
    count = true
  ): Promise<ParsedDocument[]> {
    const parser = resolveParser(
      file.extension || extname(file.relativePath),
      collection.parser,
      config.parsers
    )
    if (!parser) {
      if (count) this.#scanned += 1
      diagnostics.add({
        code: 'CM_PARSE',
        severity: 'error',
        message: `No parser for "${file.extension}"`,
        file: file.relativePath,
        collection: collection.name,
        hint: 'Register one with defineParser, or narrow the collection `include` pattern.'
      })
      return []
    }

    let parsed
    try {
      parsed = await this.#time('parse', () =>
        parser.parse({ content: file.content, path: file.absolutePath })
      )
    } catch (error) {
      // js-yaml (vendored by confbox) appends its own multi-line ASCII frame to
      // `.message`. Left alone it lands inside our tree with foreign
      // indentation and makes --json messages multi-line.
      if (count) this.#scanned += 1
      this.#recordDrafts(collection.name, file.relativePath, [])
      const { message, position } = normalizeParserError(error)
      diagnostics.add({
        code: 'CM_PARSE',
        severity: 'error',
        message,
        file: file.relativePath,
        collection: collection.name,
        ...(position
          ? {
              line: position.line,
              ...(position.column === undefined ? {} : { column: position.column })
            }
          : {}),
        ...(position ? { frame: codeFrame(file.content, position) } : {}),
        hint:
          (error as { hint?: string } | null)?.hint ?? `Parsed with the "${parser.name}" parser.`
      })
      return []
    }

    // By what the file is, not by how many it holds: a list of one took the
    // file's own id, so adding a second author renamed the first from
    // `authors` to `authors[0]`, and every reference to it broke.
    const many = Array.isArray(parsed)
    const records = Array.isArray(parsed) ? parsed : [parsed]
    if (count) {
      this.#scanned += records.length
      this.#recordsIn.set(refKey(collection.name, file.relativePath), records.length)
    }
    const meta = metaFor(file, collection.directory ?? '')
    // In a list, the first item with the key is not the one that is wrong.
    const located = many ? '' : file.content
    const out: ParsedDocument[] = []
    const leftOut: string[] = []

    for (const [index, record] of records.entries()) {
      const id = many ? `${meta.id}[${index}]` : meta.id
      const raw: Record<string, unknown> = { ...record.data }
      // Remember whether WE injected the body, so it is never reported as an
      // unknown field for a schema that simply does not want it.
      let injectedBody: string | undefined
      if (parser.hasBody && record.body !== undefined && !(BODY_FIELD in raw)) {
        raw[BODY_FIELD] = record.body
        injectedBody = BODY_FIELD
      }

      const policy = config.onValidationError
      const result = await this.#time('validate', () =>
        validateWithBody(collection.schema, raw, injectedBody)
      )

      // Before anything about the document is reported. A draft left out is
      // allowed to be half written: failing a production build over it would
      // mean finishing the post before it could be committed.
      const own = many ? { ...meta, id } : meta
      const draft = this.#isDraft(collection, result, raw, own, diagnostics)
      if (draft === undefined) continue
      if (draft && !config.drafts) {
        leftOut.push(id)
        // Its cached work is still good the next time drafts are included.
        if (count) await this.#transformCache?.retain(collection.name, id)
        continue
      }

      if (!result.ok) {
        if (policy !== 'ignore') {
          const known = Object.keys(raw)
          for (const issue of result.issues) {
            // A validator reports the field path but knows nothing about the
            // file, so locate the key ourselves to get a caret on the line.
            const at = issue.path ? findKeyPosition(located, issue.path) : undefined
            diagnostics.add({
              code: 'CM_VALIDATION',
              // fail => error (build stops). warn/skip => warning (build
              // continues); they differ only in whether the document survives.
              severity: policy === 'fail' ? 'error' : 'warning',
              message: issue.message,
              file: file.relativePath,
              ...(issue.path === undefined ? {} : { field: issue.path }),
              ...(at
                ? { line: at.line, ...(at.column === undefined ? {} : { column: at.column }) }
                : {}),
              ...(at ? { frame: codeFrame(file.content, at) } : {}),
              collection: collection.name,
              documentId: id,
              ...hintFor(issue.path, known)
            })
          }
        }
        // Only 'warn' keeps the invalid document. Emitting a record that
        // violates its own declared type makes the generated .d.ts a lie.
        if (policy !== 'warn') continue
      } else {
        reportUnknownFields(raw, result.value, injectedBody, {
          file: file.relativePath,
          source: located,
          schema: collection.schema,
          collection: collection.name,
          documentId: id,
          policy: config.onUnknownField,
          diagnostics
        })
      }

      out.push({
        id,
        meta: own,
        validated: result.ok ? result.value : raw,
        body: record.body ?? '',
        draft
      })
    }
    this.#recordDrafts(collection.name, file.relativePath, leftOut)
    return out
  }

  /**
   * What the collection's `draft` says about one document.
   *
   * Undefined when it could not say, which is reported and drops the document:
   * publishing it would be a guess, and so would leaving it out quietly.
   *
   * A document that does not match the schema is asked as it was written, and
   * only a plain `true` counts. `draft` was typed for the validated form, so
   * one that throws or returns something else there has said nothing, and the
   * validation error is what the reader needs.
   */
  #isDraft(
    collection: ResolvedCollection,
    result: ValidationResult,
    raw: Record<string, unknown>,
    meta: DocumentMeta,
    diagnostics?: DiagnosticBag
  ): boolean | undefined {
    if (!collection.draft) return false
    const ask = (data: Record<string, unknown>): unknown =>
      collection.draft!(withoutDigest({ ...data, _meta: meta } as AnyDocument))
    if (!result.ok) {
      try {
        return ask(raw) === true
      } catch {
        return false
      }
    }
    try {
      const answer = ask(result.value)
      if (typeof answer === 'boolean') return answer
      if (answer === undefined || answer === null) return false
      // A promise is truthy, so an async `draft` would hide every document.
      const got = answer instanceof Promise ? 'a promise' : describeValue(answer)
      throw new TypeError(`\`draft\` must return true or false, got ${got}`)
    } catch (error) {
      diagnostics?.add({
        code: 'CM_DRAFT',
        severity: 'error',
        message: (error as Error)?.message ?? String(error),
        file: meta.filePath,
        collection: collection.name,
        documentId: meta.id,
        hint: "Thrown by the collection's `draft` option, so this document is in no build until it is fixed."
      })
      return undefined
    }
  }

  /** Remember which drafts one source held, or that it holds none. */
  #recordDrafts(collection: string, source: string, ids: readonly string[]): void {
    const known = this.#leftOut.get(collection)
    if (ids.length === 0) {
      known?.delete(source)
      return
    }
    // Said once, not on every rebuild and again for `siblings()`.
    const before = known?.get(source) ?? []
    for (const id of ids) {
      if (!before.includes(id)) this.#logger.debug(`draft left out of "${collection}": ${id}`)
    }
    if (known) known.set(source, ids)
    else this.#leftOut.set(collection, new Map([[source, ids]]))
  }

  /** Forget the drafts of sources that are no longer there. */
  #dropGoneDrafts(collection: string, present: readonly string[]): void {
    const known = this.#leftOut.get(collection)
    if (!known || known.size === 0) return
    const kept = new Set(present)
    for (const source of known.keys()) if (!kept.has(source)) known.delete(source)
  }

  /** The ids of a collection's drafts that this build leaves out. */
  #draftIds(collection: string): string[] {
    return [...(this.#leftOut.get(collection)?.values() ?? [])].flat()
  }

  /** Parse, validate, then transform. Produces the entries that get emitted. */
  async #processFile(
    file: SourceFile,
    collection: ResolvedCollection,
    config: ResolvedConfig,
    diagnostics: DiagnosticBag,
    stack: readonly string[]
  ): Promise<StoreEntry[]> {
    const parsed = await this.#parseFile(file, collection, config, diagnostics)
    const out: StoreEntry[] = []

    for (const pending of parsed) {
      let data: Record<string, unknown> = pending.validated
      if (collection.transform) {
        const transformed = await this.#runTransform(
          collection,
          pending.validated,
          pending.meta,
          file,
          pending.body,
          diagnostics,
          stack
        )
        if (transformed === undefined) {
          this.#forgetFailed(collection.name, pending.meta)
          this.#unfinished.add(refKey(collection.name, file.relativePath))
          continue
        }
        data = transformed
      } else if (!isRecord(data)) {
        diagnostics.add(notADocument(data, pending.meta, collection))
        continue
      }

      const ownerId = ownerKey(collection.name, pending.meta)
      const owned = this.#assets.ownedBy(ownerId)
      const assetDeps = owned.length === 0 ? undefined : this.#assets.dependencies(ownerId)
      const refDeps = dedupeRefs(this.#refsFor.get(ownerId))
      const watchDeps = await this.#digestWatched(this.#watchFor.get(ownerId))
      this.#refsFor.delete(ownerId)
      this.#watchFor.delete(ownerId)

      out.push({
        id: pending.id,
        collection: collection.name,
        digest: file.digest,
        emitKey: emitKeyOf(pending.meta, assetDeps, refDeps, watchDeps),
        data,
        meta: pending.meta,
        mtimeMs: file.mtimeMs,
        size: file.size,
        ...(pending.draft ? { draft: true as const } : {}),
        ...(assetDeps === undefined ? {} : { assets: owned, assetDeps }),
        ...(refDeps === undefined ? {} : { refDeps }),
        ...(watchDeps === undefined ? {} : { watchDeps })
      })
    }
    return out
  }
}

interface UnknownFieldContext {
  file: string
  source: string
  /** For suggestions: the fields it declares, optional ones included. */
  schema: StandardSchemaV1
  collection: string
  documentId: string
  policy: Severity
  diagnostics: DiagnosticBag
}

/**
 * Report frontmatter keys the schema discarded.
 *
 * Most validators strip unknown keys silently, so `catgeory: news` simply
 * vanishes and the author never learns their typo did nothing. Comparing the
 * parsed input against the validated output recovers that signal without
 * requiring a strict schema.
 */
function reportUnknownFields(
  raw: Record<string, unknown>,
  validated: Record<string, unknown>,
  injectedBody: string | undefined,
  ctx: UnknownFieldContext
): void {
  if (ctx.policy === 'ignore') return
  // A passthrough or non-object result carries no reliable signal.
  if (validated === null || typeof validated !== 'object') return

  // The output holds only the fields the file had, so an optional field the
  // file misspelt is missing from it; the schema's own list has it. Built on
  // the first unknown key only: most documents have none.
  let declared: string[] | undefined
  for (const key of Object.keys(raw)) {
    if (key === injectedBody) continue
    if (key in validated) continue
    declared ??= [...new Set([...declaredFields(ctx.schema), ...Object.keys(validated)])]
    const at = findKeyPosition(ctx.source, key)
    ctx.diagnostics.add({
      code: 'CM_UNKNOWN_FIELD',
      severity: ctx.policy === 'fail' ? 'error' : 'warning',
      message: `"${key}" is not in the schema and was discarded`,
      file: ctx.file,
      field: key,
      ...(at ? { line: at.line, ...(at.column === undefined ? {} : { column: at.column }) } : {}),
      ...(at ? { frame: codeFrame(ctx.source, at) } : {}),
      collection: ctx.collection,
      documentId: ctx.documentId,
      ...hintForUnknown(key, declared)
    })
  }
}

function hintForUnknown(key: string, declared: readonly string[]): { hint?: string } {
  const guess = suggest(key, declared)
  return guess ? { hint: `Did you mean "${guess}"?` } : {}
}

/** A relative reference to a file that is not there. */
class MissingAssetError extends Error {
  override readonly name = 'MissingAssetError'
  readonly hint: string
  constructor(what: 'Asset' | 'Image', url: string, looked: string) {
    super(`${what} not found relative to this document: ${url}`)
    this.hint = `There is no file at ${looked}.`
  }
}

/** A relative reference that escapes the project root. */
class OutsideRootError extends Error {
  override readonly name = 'OutsideRootError'
  readonly url: string
  readonly hint: string
  constructor(url: string, resolved: string) {
    super(`"${url}" resolves outside the project root (${resolved})`)
    this.url = url
    this.hint =
      "Assets must live inside the project or a collection's directory. Move the file, or set `root` in your config."
  }
}

/** A `ctx.emitFile()` name that leaves the directory it writes into. */
class EmitOutsideError extends Error {
  override readonly name = 'EmitOutsideError'
  readonly hint =
    'Use a relative name without `..`, such as `og/post.png`. Files are written under `<output>/files`.'
  constructor(requested: string, files: string) {
    super(`ctx.emitFile("${requested}") resolves outside the output directory (${files})`)
  }
}

/** A transform asking for its own collection through `documents()`. */
export class SelfReferenceError extends Error {
  override readonly name = 'SelfReferenceError'
  readonly hint =
    "Use `ctx.siblings()` for the other documents in this collection. They are the schema-validated form, because a transform cannot see its own collection's transformed output."
  constructor(collection: string) {
    super(`Collection "${collection}" cannot read itself through documents()`)
  }
}

export class MissingReferenceError extends Error {
  override readonly name = 'MissingReferenceError'
  readonly collection: string
  readonly known: readonly string[]
  readonly hint: string
  constructor(
    collection: string,
    id: string,
    known: readonly string[],
    /** Drafts this build left out, which a reference may well name. */
    drafts: readonly string[] = []
  ) {
    super(`"${id}" not found in collection "${collection}"`)
    this.collection = collection
    this.known = known
    const ids = id.split('", "')
    // Works in dev, fails in the build: without this the reader is told that a
    // file they can see does not exist, or offered another document's id.
    const drafted = ids.filter(one => drafts.includes(one))
    if (drafted.length > 0) {
      const what = drafted.map(one => `"${one}"`).join(', ')
      this.hint = `${what} ${drafted.length === 1 ? 'is a draft' : 'are drafts'}, ${DRAFTS_LEFT_OUT}`
      return
    }
    const guess = suggest(ids[0] ?? id, known)
    this.hint = guess
      ? `Did you mean "${guess}"?`
      : `${known.length} document(s) in that collection.`
  }
}

const DRAFTS_LEFT_OUT =
  'and this build leaves drafts out. Publish it, or include drafts with `--drafts` (the `drafts` option in an integration).'

/**
 * Is what a transform got from `resolve()` or `reference()` out of date?
 *
 * `recorded` is the digest of an embedded document, `exists` for a bare
 * reference, or `missing` for one that was not there.
 */
function refChanged<T>(
  recorded: string,
  found: T | undefined,
  digest: (found: T) => string
): boolean {
  if (found === undefined || recorded === 'missing') {
    return (found === undefined) !== (recorded === 'missing')
  }
  return recorded !== 'exists' && digest(found) !== recorded
}

const refKey = (collection: string, id: string): string => `${collection}\u0000${id}`

/** Its file as well as its id, which `a.md` and `a/index.md` share. */
const ownerKey = (collection: string, meta: DocumentMeta): string =>
  refKey(collection, `${meta.filePath}\u0000${meta.id}`)

/**
 * Metadata for a record that has no file behind it.
 *
 * `filePath` becomes `<loader>:<id>`, which is what diagnostics print, so a
 * failure in a remote collection still says where it came from.
 */
function metaForRecord(record: LoadedRecord, collection: ResolvedCollection): DocumentMeta {
  const loader = collection.loader?.name ?? 'loader'
  return {
    id: record.id,
    filePath: `${loader}:${record.id}`,
    fileName: record.id,
    directory: loader,
    extension: '',
    path: record.id,
    slug: record.id.split('/').pop() ?? record.id,
    digest: record.digest
  }
}

/** Exported for its test; not part of the package's API. */
export function applySort(
  entries: StoreEntry[],
  compare: (a: AnyDocument, b: AnyDocument) => number
): void {
  // As a transform sees them: `digest` is build-internal, and a comparator
  // was handed it while every other API had it stripped.
  const docs = entries.map(toDocument)
  const order = entries.map((_, i) => i)
  order.sort((x, y) => compare(docs[x]!, docs[y]!))
  // Written back by index. `splice(0, n, ...sorted)` passed every entry as an
  // argument and overflowed the stack past ~125k documents.
  const sorted = order.map(i => entries[i]!)
  for (let i = 0; i < sorted.length; i++) entries[i] = sorted[i]!
}

function dedupeRefs(
  refs: readonly { collection: string; id: string; digest: string }[] | undefined
): { collection: string; id: string; digest: string }[] | undefined {
  if (!refs || refs.length === 0) return undefined
  const seen = new Map<string, { collection: string; id: string; digest: string }>()
  for (const ref of refs) {
    const key = `${ref.collection}\u0000${ref.id}`
    // A document that both embeds another and names it by id depends on what
    // it embedded. Whichever call came last used to win, so a reference()
    // after a resolve() left the embedded copy out of date.
    if (ref.digest === 'exists' && seen.has(key)) continue
    seen.set(key, ref)
  }
  return [...seen.values()].sort(
    (a, b) => a.collection.localeCompare(b.collection) || a.id.localeCompare(b.id)
  )
}

const entryIndexes = new WeakMap<readonly StoreEntry[], Map<string, StoreEntry>>()

/** A built collection's entries by id. Searching the list per reference made
 *  ten thousand posts naming one of a thousand tags ten million comparisons. */
function entryIndex(entries: readonly StoreEntry[]): Map<string, StoreEntry> {
  let found = entryIndexes.get(entries)
  if (found === undefined) {
    found = new Map(entries.map(e => [e.id, e] as const))
    entryIndexes.set(entries, found)
  }
  return found
}

/**
 * Everything a document's output depends on: which document it is, its source,
 * every asset it references and every document it embedded.
 *
 * Which one, because `_meta` is output too. Keyed by content alone, a file
 * renamed without an edit looked unchanged: a page listing the collection kept
 * linking the old id, and `a.md` moved to `a/index.md` kept its old `_meta`,
 * until the dev server was restarted.
 */
function emitKeyOf(
  meta: DocumentMeta,
  assets: StoreEntry['assetDeps'],
  refs: StoreEntry['refDeps'],
  watched: StoreEntry['watchDeps']
): string {
  return cacheKey(
    meta.id,
    meta.filePath,
    meta.digest,
    ...(assets ?? []).map(d => d.digest),
    ...(refs ?? []).map(r => `${r.collection}/${r.id}@${r.digest}`),
    ...(watched ?? []).map(w => `${w.path}@${w.digest}`)
  )
}

const entryDigests = new WeakMap<readonly StoreEntry[], string>()

/** What `documents()` depends on: every entry of the collection. Remembered,
 *  because every document that calls it asks. */
function entriesDigest(entries: readonly StoreEntry[]): string {
  let found = entryDigests.get(entries)
  if (found === undefined) {
    found = cacheKeyOf(entries.map(e => e.emitKey))
    entryDigests.set(entries, found)
  }
  return found
}

const collectionDigests = new WeakMap<readonly AnyDocument[], string>()

/**
 * What `siblings()` depends on: every validated document of the collection.
 *
 * Remembered per list, which `#validatedDocuments` makes once per collection
 * per build. Every document calling `siblings()` stringified and hashed the
 * whole collection, as did every reuse check: 4,000 documents took 30 s to
 * build, nearly all of it here.
 */
function collectionDigest(all: readonly AnyDocument[]): string {
  let found = collectionDigests.get(all)
  if (found === undefined) {
    found = cacheKeyOf(all.map(d => stableStringify(d)))
    collectionDigests.set(all, found)
  }
  return found
}

const indexes = new WeakMap<readonly AnyDocument[], Map<string, AnyDocument>>()

/** The validated documents by id, for references into a document's own collection. */
function byId(all: readonly AnyDocument[]): Map<string, AnyDocument> {
  let found = indexes.get(all)
  if (found === undefined) {
    found = new Map()
    // The first of a repeated id wins, as `find` did.
    for (const doc of all) if (!found.has(doc._meta.id)) found.set(doc._meta.id, doc)
    indexes.set(all, found)
  }
  return found
}

/** What a reference into its own collection depends on: the validated form. */
function selfDigest(doc: AnyDocument): string {
  return cacheKey(stableStringify(doc))
}

/**
 * A validated document without its build-internal digest, as toDocument
 * strips it. Everything `#validatedDocuments` returns goes through here:
 * `siblings()` hands those documents to transforms, and a transform that
 * embedded one wrote `_meta.digest` into the generated module.
 */
function withoutDigest(doc: AnyDocument): AnyDocument {
  const { digest: _digest, ...meta } = doc._meta as DocumentMeta
  return { ...doc, _meta: meta }
}

/**
 * A store entry as a transform sees it.
 *
 * `digest` is stripped for the same reason the emitter strips it: it is a
 * build-internal value, and an embedded document is written to disk just like
 * any other, so leaking it here puts it right back in the output.
 */
function toDocument(entry: StoreEntry): AnyDocument {
  const { digest: _digest, ...meta } = entry.meta
  return { ...entry.data, _meta: meta }
}

/**
 * The directory a document's relative paths resolve against.
 *
 * `meta.filePath` is relative to the collection's directory, not the project
 * root. Resolving it against the root pointed `addWatchFile('./x')` at a file
 * that did not exist for every collection outside the root, so the document
 * never rebuilt. A loader's documents have no file of their own, so theirs
 * resolve against the project root.
 */
function directoryOf(
  meta: DocumentMeta,
  collection: ResolvedCollection,
  config: ResolvedConfig
): string {
  return collection.directory === undefined
    ? config.root
    : dirname(resolve(collection.directory, meta.filePath))
}

const isRecord = (value: unknown): boolean =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * A schema that ends in `.transform(d => d.title)` produces a string. With a
 * `transform` to make a document of it, that is fine. Without one it was
 * spread into the output, one numbered field per character.
 */
function notADocument(
  value: unknown,
  meta: DocumentMeta,
  collection: ResolvedCollection
): Diagnostic {
  return {
    code: 'CM_VALIDATION',
    severity: 'error',
    message: `the schema must produce an object, got ${describeValue(value)}`,
    file: meta.filePath,
    collection: collection.name,
    documentId: meta.id,
    hint: 'A document is an object. Return one from the schema, or make one in a `transform`.'
  }
}

/** `logger`, without the credentials a loader has declared by the time it logs. */
function redacting(logger: Logger, sent: readonly string[]): Logger {
  return {
    info: message => logger.info(redactSecrets(message, sent)),
    warn: message => logger.warn(redactSecrets(message, sent)),
    debug: message => logger.debug(redactSecrets(message, sent))
  }
}

function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return typeof value
}

/**
 * For a field the schema wants and the file lacks, the file's key that looks
 * like a typo of it. The schema's name is the one to keep: suggesting the
 * file's key, as this did, recommended the typo.
 */
function hintFor(field: string | undefined, known: readonly string[]): { hint?: string } {
  if (!field) return {}
  const root = field.split(/[.[]/)[0]
  if (!root || known.includes(root)) return {}
  const typo = suggest(root, known)
  return typo ? { hint: `The file has "${typo}". Did you mean "${root}"?` } : {}
}

export function createBuilder(options: BuilderOptions = {}): Builder {
  return new Builder(options)
}

export type { Diagnostic }
