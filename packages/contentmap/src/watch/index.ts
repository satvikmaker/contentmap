import { watch as chokidarWatch, type FSWatcher } from 'chokidar'
import { stat } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import type { BuildResult, Logger, ResolvedCollection, ResolvedConfig } from '../types.ts'
// Shared, not a local copy: the copy tested for a leading separator, so on
// Windows a path on another drive counted as inside the output directory.
import { isWithin } from '../utils/paths.ts'

export interface WatchHooks {
  /** Rebuild. `changed` is empty for a full rebuild. */
  rebuild(changed: ReadonlySet<string>, reason: string): Promise<BuildResult>
  /** Reload the config and rebuild everything. */
  reload(path: string): Promise<BuildResult | undefined>
  logger: Logger
  /**
   * Whether a path is something the build itself wrote outside the output
   * directory — a file from an `afterBuild` hook. Its events are ignored:
   * reacting to them would start a build from every build, forever, for any
   * hook whose output is not byte-identical each time.
   */
  isOutput?(path: string): boolean
}

export interface WatchOptions {
  /**
   * A watcher supplied by the host, when one exists.
   *
   * Vite already runs a watcher over the project; adding a second one doubles
   * the inotify handles and produces two events per edit. Astro and fumadocs
   * both take the host's, and so does the Vite plugin. The Nuxt module does
   * not: it starts its own.
   */
  watcher?: FSWatcher
  /** Trailing-edge debounce, in milliseconds. */
  debounce?: number
  signal?: AbortSignal
}

export interface WatchHandle {
  close(): Promise<void>
  /**
   * Recompute the watched set.
   *
   * Called after a config reload and after each build. A config that adds a
   * collection introduces a directory nobody was watching, and a transform
   * calling `addWatchFile()` names a file that only becomes known once it has
   * run — in both cases the first build teaches us what to watch.
   */
  sync(config: ResolvedConfig, extra?: Iterable<string>): void
  /** Paths currently watched, for diagnostics and tests. */
  readonly paths: readonly string[]
  /**
   * What an event on this path does: reload the config, rebuild the content,
   * or nothing.
   *
   * The rule the watcher applies to its own events, for a host that takes the
   * events itself. The Astro loader does: it rebuilds on Astro's watcher, and
   * a copy of this rule there could miss what only the builder knows, such
   * as the files an `afterBuild` hook wrote into a collection directory.
   */
  classify(path: string): 'config' | 'content' | undefined
}

/** What `startWatch()` gives the builder, and its public type leaves out. */
export interface StartedWatch extends WatchHandle {
  readonly closed: boolean
  /** Handle a change the watcher was not there to report. */
  notice(path: string): void
}

/** How often the paths watched by name are looked for. */
const REVISIT_MS = 1_000

/**
 * Watch content and rebuild.
 *
 * Two properties matter more than anything else here.
 *
 * Events are debounced on the trailing edge, so a burst of writes — an editor
 * saving, a `git checkout`, a formatter sweeping a directory — becomes one
 * rebuild rather than one per file.
 *
 * At most one build runs at a time, with a single pending slot. Content
 * Collections has neither: ten rapid writes there produced ten concurrent
 * builds, all writing the same output files. Coalescing means the queue can
 * never grow beyond "something changed while we were busy", which is all the
 * information a rebuild needs.
 */
export async function startWatch(
  config: ResolvedConfig,
  hooks: WatchHooks,
  options: WatchOptions = {}
): Promise<WatchHandle> {
  const debounceMs = options.debounce ?? 50
  const owned = options.watcher === undefined

  // The config events are judged against: replaced by every sync(), so a
  // dependency the config gained in a reload counts as config, not content.
  let active = config
  const watchPaths = collectWatchPaths(config)
  // Everything watched by name: the config, its imports, collection
  // directories, and the files a build asked for. Declared before the watcher,
  // whose `ignored` reads it.
  let current = new Set(watchPaths)
  // Those of them that are not there.
  const gone = new Set<string>()
  // Which folder each of them was. One deleted and made again between two looks
  // was never missing, and is still not the one chokidar holds on to. Its time
  // of creation too, because Linux gives the next folder the same inode.
  const folders = new Map<string, string>()
  const look = async (path: string): Promise<boolean> => {
    const info = await stat(path).catch(() => undefined)
    if (!info) {
      gone.add(path)
      return false
    }
    if (info.isDirectory()) {
      const folder = `${info.dev}:${info.ino}:${info.birthtimeMs}`
      if ((folders.get(path) ?? folder) !== folder) gone.add(path)
      folders.set(path, folder)
    }
    return true
  }

  const launch = async (): Promise<FSWatcher> => {
    const created = chokidarWatch([...current], {
      ignoreInitial: true,
      ignored: (path: string) => isIgnored(path, active, current)
    })
    // Wait for the initial scan before returning.
    //
    // chokidar reports nothing until it has walked the tree, so resolving early
    // means an edit made right after `watch()` is silently dropped — the caller
    // believes it is watching when it is not yet. Only meaningful for a watcher
    // we created; a host's is already running.
    await new Promise<void>((resolveReady, rejectReady) => {
      const onReady = (): void => {
        created.off('error', onError)
        resolveReady()
      }
      const onError = (error: unknown): void => {
        created.off('ready', onReady)
        rejectReady(error instanceof Error ? error : new Error(String(error)))
      }
      created.once('ready', onReady)
      created.once('error', onError)
    })
    reportErrors(created, hooks.logger)
    return created
  }

  if (owned) for (const path of watchPaths) await look(path)
  let watcher = options.watcher ?? (await launch())
  if (options.watcher) watcher.add(watchPaths)

  let pendingPaths = new Set<string>()
  let pendingConfig: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined
  let queued = false
  let closed = false

  const flush = async (): Promise<void> => {
    if (closed) return
    if (running) {
      // One pending slot. Anything arriving while a build runs is captured by
      // the accumulating sets, so a second queue entry would add nothing.
      queued = true
      return
    }
    running = (async () => {
      do {
        queued = false
        const changed = pendingPaths
        const configPath = pendingConfig
        pendingPaths = new Set()
        pendingConfig = undefined

        try {
          // A reload builds everything, the changed files included. One that
          // was refused built nothing: they still need the config in place.
          let reloaded = false
          if (configPath) {
            hooks.logger.info('config changed, reloading')
            reloaded = (await hooks.reload(configPath)) !== undefined
          }
          if (!reloaded && changed.size > 0) {
            await hooks.rebuild(changed, describe(changed))
          }
        } catch (error) {
          // A failed rebuild must not stop the watcher; the next save is
          // usually the fix.
          hooks.logger.warn(`rebuild failed: ${(error as Error).message}`)
          // With the files this one was for. A rebuild reads only what it is
          // told has changed, so without them it kept their old version until
          // someone saved each of them again.
          for (const path of changed) pendingPaths.add(path)
        }
      } while (queued && !closed)
    })()
    try {
      await running
    } finally {
      running = undefined
    }
  }

  const schedule = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, debounceMs)
  }

  const classify = (path: string): 'config' | 'content' | undefined => {
    const absolute = resolve(path)
    if (isIgnored(absolute, active, current) || hooks.isOutput?.(absolute) === true)
      return undefined
    // A host watcher also reports files outside our content and dependencies.
    if (![...current].some(watched => isWithin(watched, absolute))) return undefined
    return isConfigPath(absolute, active) ? 'config' : 'content'
  }

  const onEvent = (event: string, path: string): void => {
    if (closed) return
    if (owned && event.startsWith('unlink') && current.has(resolve(path))) gone.add(resolve(path))
    if (event === 'addDir' || event === 'unlinkDir') return
    const kind = classify(path)
    if (kind === undefined) return
    const absolute = resolve(path)
    if (kind === 'config') pendingConfig = absolute
    else pendingPaths.add(absolute)
    schedule()
  }

  watcher.on('all', onEvent)

  /**
   * Begin again when something watched by name has come back.
   *
   * chokidar holds on to the folder it found. Once that is deleted, one that
   * takes its place is never looked at, nor is one that was not there to begin
   * with. After `git checkout` of a branch without `content/` and back, or when
   * the first page was written after `contentmap dev` had started, nothing was
   * ever rebuilt. No event tells, so these few paths are looked at.
   */
  let visit: ReturnType<typeof setTimeout> | undefined
  let visiting: Promise<void> | undefined
  const revisit = async (): Promise<void> => {
    const back: string[] = []
    const lost: string[] = []
    // Not the files a build asked for, unless one is gone: a session can watch
    // thousands of images.
    for (const path of new Set([...collectWatchPaths(active), ...gone])) {
      const known = gone.has(path)
      if (await look(path)) {
        if (gone.delete(path) && current.has(path)) back.push(path)
      } else if (!known && current.has(path)) lost.push(path)
    }
    // Deno sends no event for a folder deleted together with the one above it.
    for (const path of lost) onEvent('unlink', path)
    if (back.length === 0 || closed) return
    watcher.off('all', onEvent)
    await watcher.close()
    try {
      watcher = await launch()
    } catch (error) {
      for (const path of back) gone.add(path) // for the next look
      throw error
    }
    watcher.on('all', onEvent)
    for (const path of back) onEvent('change', path)
  }
  const keepLooking = (): void => {
    visit = setTimeout(() => {
      visiting = revisit()
        .catch((error: unknown) => {
          hooks.logger.warn(`could not watch again: ${(error as Error).message}`)
        })
        .then(() => {
          if (!closed) keepLooking()
        })
    }, REVISIT_MS)
    visit.unref()
  }
  if (owned) keepLooking()

  const sync = (next: ResolvedConfig, extra: Iterable<string> = []): void => {
    if (closed) return
    active = next
    const wanted = new Set([...collectWatchPaths(next), ...extra])
    // Replaced before adding: `add` consults `ignored`, which must already
    // count a new path as named, or one in a hidden folder is skipped.
    const before = current
    current = wanted
    for (const path of wanted) {
      // `add` returns before the OS watch is live. On macOS especially, a file
      // written inside that window is never reported, and there is no
      // per-path ready signal to await — so what this offers is eventual, not
      // immediate. Three tests asserted the immediate version and each
      // surfaced as a platform-specific flake before that was understood.
      if (before.has(path)) continue
      watcher.add(path)
      if (owned) void look(path)
    }
    for (const path of before) {
      // Never unwatch a path the host gave us; it may be watching it for its
      // own reasons.
      if (!wanted.has(path) && owned) {
        watcher.unwatch(path)
        gone.delete(path)
        folders.delete(path)
      }
    }
  }

  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    if (timer) clearTimeout(timer)
    clearTimeout(visit)
    await visiting
    watcher.off('all', onEvent)
    // Wait for work already in flight.
    //
    // Returning while a rebuild is still writing means the caller's next move —
    // deleting a temp directory, swapping a deployment — races with our own
    // output. `closed` stops the loop from starting another pass.
    if (running) await running.catch(() => undefined)
    // Only close a watcher we created. Closing the host's would take its dev
    // server down with it.
    if (owned) await watcher.close()
  }

  options.signal?.addEventListener('abort', () => void close(), { once: true })
  // Aborted while the watcher started, it says so no more.
  if (options.signal?.aborted) await close()

  const handle: StartedWatch = {
    close,
    sync,
    classify,
    notice: path => onEvent('change', path),
    get closed() {
      return closed
    },
    get paths() {
      return [...current].sort()
    }
  }
  return handle
}

/**
 * Log a running watcher's errors.
 *
 * An `error` event nobody listens to is thrown, so a folder without read
 * permission, or one file more than the system lets a process watch, ended
 * `contentmap dev`. Once per kind: running out of watches reports each file.
 *
 * Exported for its test.
 */
export function reportErrors(watcher: Pick<FSWatcher, 'on'>, logger: Logger): void {
  const reported = new Set<string>()
  watcher.on('error', (error: unknown) => {
    const { code, message } = error as { code?: unknown; message?: unknown }
    const kind = String(code ?? message)
    if (reported.has(kind)) return
    reported.add(kind)
    logger.warn(
      `the file watcher reported an error, so some changes may not be seen: ${String(message ?? error)}`
    )
  })
}

function collectWatchPaths(config: ResolvedConfig): string[] {
  const paths = new Set<string>([config.configPath])
  for (const dep of config.configDeps) paths.add(dep)
  for (const collection of Object.values(config.collections)) {
    if (collection.directory) paths.add(collection.directory)
  }
  return [...paths].sort()
}

function isConfigPath(path: string, config: ResolvedConfig): boolean {
  return path === config.configPath || config.configDeps.includes(path)
}

/**
 * What the watcher skips.
 *
 * Never our own output: a build writes into the output directory, which would
 * fire the watcher, which would rebuild, which would write again.
 *
 * Beyond that, exactly what the scan skips, so that a file that builds is a
 * file that rebuilds. The scan globs each collection's `include` from its
 * directory and, like any glob, passes over hidden entries the pattern does
 * not name. The dot rule used to be applied to the whole path below the
 * project root, so a collection in `.content/posts`, or a `.drafts/*.md`
 * include, built and then never rebuilt. It is now applied below a collection
 * directory only, and only where that collection's `include` would skip it.
 * A file the build named itself (the config, an import, an asset, an
 * `addWatchFile()`) is watched wherever it is. `node_modules` below a
 * collection directory stays unwatched unless the `include` names it: the scan
 * does read it, but a recursive watch over it costs a handle per directory.
 */
function isIgnored(path: string, config: ResolvedConfig, watched: ReadonlySet<string>): boolean {
  const absolute = resolve(path)
  if (isWithin(config.output.dir, absolute)) return true
  if (isWithin(config.output.assets, absolute)) return true
  if (watched.has(absolute)) return false

  let below = false
  for (const scan of scansOf(config)) {
    if (!isWithin(scan.directory, absolute)) continue
    below = true
    if (scan.takes(relative(scan.directory, absolute))) return false
  }
  if (below) return true

  // Below no collection: a host watcher's event, or something inside a
  // directory a transform asked to watch. Hidden folders and dependencies
  // there are not content.
  if (!isWithin(config.root, absolute)) return false
  return relative(config.root, absolute)
    .split(sep)
    .some(segment => hidden(segment, NONE))
}

interface Scan {
  directory: string
  /** Whether the scan descends into, or reads, this path below `directory`. */
  takes(rel: string): boolean
}

/** The skipped segments an `include` names, as `.drafts` in `.drafts/*.md`. */
interface Named {
  /** A glob around a dot (`.*`, `{.a,b}`): any hidden segment may match. */
  readonly anyHidden: boolean
  readonly names: ReadonlySet<string>
}

const NONE: Named = { anyHidden: false, names: new Set() }

const scans = new WeakMap<ResolvedConfig, readonly Scan[]>()

function scansOf(config: ResolvedConfig): readonly Scan[] {
  let found = scans.get(config)
  if (found) return found
  found = Object.values(config.collections).flatMap(collection => {
    if (collection.directory === undefined) return []
    const allowed = namedBy(collection.include)
    const takes = (rel: string): boolean => !rel.split(sep).some(s => hidden(s, allowed))
    return [{ directory: collection.directory, takes }]
  })
  scans.set(config, found)
  return found
}

/**
 * The skipped segments a collection's `include` asks for.
 *
 * A glob matches a hidden entry only where the pattern spells the dot out:
 * `.drafts/*.md` reads `.drafts`, `.*\/*.md` reads every hidden folder, and
 * `**\/*.md` reads none. A literal segment is taken by name; glob syntax
 * around a dot is taken as allowing any hidden segment, which can only watch
 * more than the scan reads, never less.
 */
function namedBy(include: ResolvedCollection['include']): Named {
  const names = new Set<string>()
  let anyHidden = false
  for (const pattern of include === undefined ? [] : [include].flat()) {
    for (const segment of String(pattern).split('/')) {
      const glob = /[*?[\]{}()!+@,|]/.test(segment)
      if (segment.includes('node_modules')) names.add('node_modules')
      if (!/(?:^|[{,(|])\./.test(segment)) continue
      if (glob) anyHidden = true
      else names.add(segment)
    }
  }
  return { anyHidden, names }
}

/** A segment the scan skips unless the `include` names it. */
function hidden(segment: string, allowed: Named): boolean {
  if (segment === 'node_modules') return !allowed.names.has(segment)
  if (!segment.startsWith('.') || segment === '.') return false
  return !allowed.anyHidden && !allowed.names.has(segment)
}

/**
 * Whether watching the collection directories already covers `path`: it lies
 * below one of them where that collection's scan reads.
 *
 * For the builder, which watches by name what it depends on and the
 * directories do not cover, such as an image in `content/.images/`.
 */
export function coveredByCollections(path: string, config: ResolvedConfig): boolean {
  return scansOf(config).some(
    scan => isWithin(scan.directory, path) && scan.takes(relative(scan.directory, path))
  )
}

function describe(changed: ReadonlySet<string>): string {
  const [first] = changed
  if (changed.size === 1 && first) return first
  return `${changed.size} files`
}

export { dirname }
