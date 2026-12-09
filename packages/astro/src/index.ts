import { relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BuildFailedError,
  createBuilder,
  formatDiagnostics,
  type AnyDocument,
  type BuildResult,
  type BuilderOptions,
  type ResolvedConfig,
  type WatchHandle
} from 'contentmap'

/** The slice of Astro's loader context this loader uses. */
export interface AstroLoaderContext {
  collection: string
  /** Present when Astro is refreshing on demand rather than syncing. */
  refreshContextData?: Record<string, unknown>
  store: {
    clear(): void
    set(entry: { id: string; data: Record<string, unknown>; body?: string; digest?: string }): void
  }
  logger: { info(msg: string): void; warn(msg: string): void; error?(msg: string): void }
  parseData(input: { id: string; data: Record<string, unknown> }): Promise<Record<string, unknown>>
  generateDigest(data: Record<string, unknown> | string): string
  /** Astro's config. `root` is the project directory, as a file URL. */
  config?: { root?: URL | string }
  /** Vite's watcher, handed to loaders in dev only. */
  watcher?: {
    on(event: string, cb: (path: string) => void): void
    off?(event: string, cb: (path: string) => void): void
    add?(paths: string | readonly string[]): void
  }
}

export interface AstroLoaderOptions extends BuilderOptions {
  /** contentmap collection to expose. Defaults to the Astro collection's name. */
  collection?: string
}

interface Session {
  builder: ReturnType<typeof createBuilder>
  options: BuilderOptions
  config: ResolvedConfig
  /** Where the builder's own warnings go: the first collection's logger. */
  logger: AstroLoaderContext['logger']
  /** The current build: in flight, or the last one. */
  build: Promise<BuildResult>
  running: boolean
  builds: number
  /** Dev only: each collection's way to take a rebuild into its store. */
  collections: Map<string, Subscription>
  timer?: ReturnType<typeof setTimeout> | undefined
  /** A config file changed: the next rebuild reads the config again. */
  reload?: boolean
  /** The build last reported. load() runs per collection; one report is enough. */
  reported?: Promise<BuildResult>
  /**
   * Dev only: the builder's own record of what it depends on, which is the
   * only place the files transforms named with `addWatchFile()` are known.
   * It is handed an inert watcher, so it never rebuilds by itself.
   */
  watched?: WatchHandle
  /** Dev only: add paths to the watcher Astro handed the latest load(). */
  add?: (paths: readonly string[]) => void
}

interface Subscription {
  /** Store what a rebuild produced. */
  refresh(result: BuildResult): Promise<void>
  /** Stop listening to the watcher. */
  off(): void
}

/**
 * Shared across loader instances, keyed by config path.
 *
 * Astro calls `load()` once per collection, and a project declares one loader
 * per collection, so each gets its own instance. Building inside each of them
 * means N full builds of the whole project for N collections.
 */
const sessions = new Map<string, Session>()

/** Builds performed for a config path. Exposed for tests and diagnostics. */
export function buildCountFor(configPath: string): number {
  return sessions.get(configPath)?.builds ?? 0
}

/**
 * Expose a contentmap collection to Astro's content layer.
 *
 * A loader rather than a parallel pipeline, deliberately. Astro already owns
 * storage, `getCollection()`, HMR and type emission, and its loader contract is
 * the best design in this space. Reimplementing any of it would mean two
 * sources of truth inside one project.
 */
export interface ContentmapAstroLoader {
  name: string
  /** Builds performed for this loader's config path. */
  readonly buildCount: number
  load(context: AstroLoaderContext): Promise<void>
}

export function contentmapLoader(options: AstroLoaderOptions = {}): ContentmapAstroLoader {
  const { collection: collectionName, ...builderOptions } = options
  const loader = {
    name: 'contentmap',
    /** Builds this loader's config path has performed. */
    get buildCount(): number {
      return key === undefined ? 0 : buildCountFor(key)
    },
    async load(context: AstroLoaderContext): Promise<void> {
      const name = collectionName ?? context.collection
      const dev = context.watcher !== undefined
      // Astro's root, not the current directory: `astro build --root site`
      // runs from elsewhere, and contentmap looked for its config there.
      const root = context.config?.root
      const options: BuilderOptions =
        builderOptions.root === undefined && builderOptions.config === undefined && root !== undefined
          ? { ...builderOptions, root: typeof root === 'string' ? root : fileURLToPath(root) }
          : builderOptions
      // In dev every load() is a sync Astro asked for — a re-sync after the
      // content config changed, or a refresh — so it gets a build of its own.
      // Reusing the first one stored the same documents again, whatever had
      // changed on disk.
      const session = await acquire(
        options,
        dev || Boolean(context.refreshContextData),
        context.logger
      )

      const result = await session.build
      report(context, session, result)
      await store(context, session, name)

      if (context.watcher) await subscribe(context, session, name)
    }
  }

  let key: string | undefined

  /**
   * Errors fail a production build; in dev they are reported and the sync
   * goes on. Warnings are reported in both, as `contentmap build` prints
   * them: a misspelt key that the CLI warned about was silent under
   * `astro build`.
   */
  function report(context: AstroLoaderContext, session: Session, result: BuildResult): void {
    // `astro build` fails on exactly what makes `contentmap build` exit 1;
    // this used to warn and carry on, so an invalid document vanished from
    // the site. Astro hands a loader a watcher only in dev, which reports and
    // carries on, as `contentmap dev` does.
    if (result.errors > 0 && context.watcher === undefined) throw new BuildFailedError(result)
    if (session.reported === session.build) return
    session.reported = session.build
    const text = formatDiagnostics(result)
    if (!text) return
    if (result.errors > 0 && context.logger.error) context.logger.error(text)
    else context.logger.warn(text)
  }

  async function store(context: AstroLoaderContext, session: Session, name: string): Promise<void> {
    const documents = session.builder.documentsOf(name)
    if (documents.length === 0 && !session.builder.collectionNames().includes(name)) {
      throw new Error(
        `contentmap: no collection named "${name}". Known: ${session.builder.collectionNames().join(', ') || '(none)'}`
      )
    }
    context.store.clear()
    for (const doc of documents as AnyDocument[]) {
      const meta = doc['_meta'] as { id: string } | undefined
      const id = meta?.id ?? String(doc['id'] ?? '')
      const data = await context.parseData({ id, data: doc })
      context.store.set({ id, data, digest: context.generateDigest(doc) })
    }
    context.logger.info(`contentmap: ${documents.length} document(s) in "${name}"`)
  }

  /**
   * Rebuild when content changes, as Astro's own `glob()` loader does.
   *
   * The loader never listened, so `astro dev` showed the content it started
   * with until the server restarted. It listens on Astro's watcher, which is
   * Vite's, rather than starting a second one. Astro drops every listener a
   * loader added before a full re-sync and calls load() again, which adds it
   * back; a refresh calls load() without dropping them, so the previous one
   * is removed first.
   */
  async function subscribe(context: AstroLoaderContext, session: Session, name: string): Promise<void> {
    const watcher = context.watcher!
    session.collections.get(name)?.off()
    const onEvent = (path: string): void => {
      const kind = classify(session, path)
      if (kind === undefined) return
      if (kind === 'config') session.reload = true
      schedule(session, context)
    }
    const events = ['add', 'change', 'unlink'] as const
    for (const event of events) watcher.on(event, onEvent)
    session.collections.set(name, {
      refresh: async result => {
        report(context, session, result)
        await store(context, session, name)
      },
      off: () => {
        for (const event of events) watcher.off?.(event, onEvent)
      }
    })
    // Content, and files transforms read, can live outside the directory
    // Vite watches. The builder adds what it learns after each build through
    // `session.add`; a watcher Astro has just replaced gets everything again.
    session.add = paths => watcher.add?.(paths)
    if (session.watched) session.add(session.watched.paths)
    else await track(session)
  }

  /** One rebuild for a burst of events, taken into every collection's store. */
  function schedule(session: Session, context: AstroLoaderContext): void {
    if (session.timer) clearTimeout(session.timer)
    session.timer = setTimeout(() => {
      session.timer = undefined
      void (async () => {
        try {
          // One build at a time on a builder.
          await session.build.catch(() => undefined)
          if (session.reload) {
            session.reload = false
            await renew(session)
          }
          start(session)
          const result = await session.build
          for (const subscription of session.collections.values()) await subscription.refresh(result)
        } catch (error) {
          // A failed rebuild must not stop the next one; the next save is
          // usually the fix.
          context.logger.warn(`contentmap: rebuild failed: ${(error as Error).message}`)
        }
      })()
    }, 50)
  }

  /**
   * One build per sync, shared by every collection.
   *
   * A fresh one — every dev sync, or Astro passing `refreshContextData` —
   * starts a new build, because that is the caller saying the content has
   * moved. Collections loading while one is running join it: Astro loads
   * them all at once.
   */
  async function acquire(
    builderOptions: BuilderOptions,
    fresh: boolean,
    logger: AstroLoaderContext['logger']
  ): Promise<Session> {
    const probe = createBuilder(builderOptions)
    const config = await probe.resolve()
    key = config.configPath

    const existing = sessions.get(config.configPath)
    if (existing) {
      await probe.close()
      if (fresh && !existing.running) start(existing)
      await existing.build.catch(() => undefined)
      return existing
    }

    const session: Session = {
      builder: probe,
      options: builderOptions,
      config,
      logger,
      build: Promise.resolve(undefined as never),
      running: false,
      builds: 0,
      collections: new Map()
    }
    forward(session)
    sessions.set(config.configPath, session)
    start(session)
    await session.build.catch(() => undefined)
    return session
  }

  return loader
}

function start(session: Session): void {
  session.builds++
  session.running = true
  session.build = session.builder.build().finally(() => {
    session.running = false
  })
  // Handled here so a rebuild nobody awaits cannot crash the dev server.
  session.build.catch(() => undefined)
}

/**
 * A fresh builder for a changed config.
 *
 * A builder keeps the config it resolved, so an edit to contentmap.config.ts
 * would otherwise go unseen until the dev server restarted.
 */
async function renew(session: Session): Promise<void> {
  const builder = createBuilder(session.options)
  const config = await builder.resolve()
  await session.builder.close()
  session.builder = builder
  session.config = config
  forward(session)
  await track(session)
}

/**
 * Have the builder keep its own list of what a rebuild depends on.
 *
 * The collection directories and the config are known from the config, but a
 * file a transform reads and names with `ctx.addWatchFile()` is known only to
 * the builder, after a build. Editing one rebuilt under `contentmap dev` and
 * the Vite plugin and did nothing under `astro dev`. The builder's watch
 * handle tracks exactly that set. It is handed a watcher that only forwards
 * `add` to Astro's, so the paths get watched while the rebuilds stay here,
 * one at a time with the syncs Astro asks for.
 */
async function track(session: Session): Promise<void> {
  const inert = {
    on: () => inert,
    off: () => inert,
    unwatch: () => inert,
    add: (paths: string | readonly string[]) => {
      session.add?.(typeof paths === 'string' ? [paths] : paths)
      return inert
    }
  }
  session.watched = await session.builder.watch({ watcher: inert as never })
}

/**
 * Forward the session's builder's warnings, once per builder and before its
 * first build.
 *
 * They are what the builder says when it carries on degraded, a remote
 * collection served from its last successful fetch, say, and they were
 * dropped: only the result was read. They are not diagnostics, which
 * `report` prints, so neither repeats the other.
 */
function forward(session: Session): void {
  const { logger } = session
  session.builder.on(event => {
    if (event.type === 'log' && event.level === 'warn') logger.warn(`contentmap: ${event.message}`)
  })
}

/**
 * Whether a changed path matters, and how.
 *
 * The same rule as contentmap's own watcher (`isIgnored` in core's
 * watch/index.ts), so `astro dev` rebuilds on exactly what `contentmap dev`
 * does. Vite's watcher reports the whole project, and the output directory is
 * in it: rebuilding on our own writes would rebuild on every build, forever.
 * So is Astro's `.astro/`, which it rewrites after every sync: with a
 * collection directory of `.` that was a rebuild loop.
 */
function classify(session: Session, path: string): 'config' | 'content' | undefined {
  const { config } = session
  const absolute = resolve(path)
  // What the builder watches: the collection directories, the config and its
  // imports, and every file a transform named with `addWatchFile()`.
  const watched = new Set(session.watched?.paths ?? watchedByConfig(config))
  if (ignored(config, absolute, watched)) return undefined
  if (![...watched].some(entry => within(entry, absolute))) return undefined
  return absolute === config.configPath || config.configDeps.includes(absolute) ? 'config' : 'content'
}

function watchedByConfig(config: ResolvedConfig): string[] {
  const paths = [config.configPath, ...config.configDeps]
  for (const collection of Object.values(config.collections)) {
    if (collection.directory) paths.push(collection.directory)
  }
  return paths
}

/**
 * What contentmap's watcher skips: its own output, and beyond that exactly
 * what the scan skips.
 *
 * Below a collection directory, a hidden folder (or `node_modules`) is skipped
 * only where that collection's `include` does not name it, as a glob passes
 * over it: `.drafts/*.md` reads `.drafts`, `**\/*.md` reads no hidden folder.
 * A collection directory that is itself under a dot folder, such as
 * `.content/posts`, is read like any other. Below no collection, hidden
 * folders and dependencies inside the project are never content. A file the
 * build named itself is watched wherever it is.
 */
function ignored(config: ResolvedConfig, absolute: string, watched: ReadonlySet<string>): boolean {
  if (within(config.output.dir, absolute) || within(config.output.assets, absolute)) return true
  if (watched.has(absolute)) return false

  let below = false
  for (const collection of Object.values(config.collections)) {
    if (!collection.directory || !within(collection.directory, absolute)) continue
    below = true
    const allowed = namedBy(collection.include)
    const rel = relative(collection.directory, absolute)
    if (!rel.split(sep).some(segment => hidden(segment, allowed))) return false
  }
  if (below) return true

  if (!within(config.root, absolute)) return false
  return relative(config.root, absolute)
    .split(sep)
    .some(segment => hidden(segment, NONE))
}

/** The skipped segments an `include` names, as `.drafts` in `.drafts/*.md`. */
interface Named {
  /** A glob around a dot (`.*`, `{.a,b}`): any hidden segment may match. */
  readonly anyHidden: boolean
  readonly names: ReadonlySet<string>
}

const NONE: Named = { anyHidden: false, names: new Set() }

/**
 * The skipped segments a collection's `include` asks for. A literal segment
 * is taken by name; glob syntax around a dot allows any hidden segment, which
 * can only watch more than the scan reads, never less.
 */
function namedBy(include: string | readonly string[] | undefined): Named {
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

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !rel.includes(':'))
}

export default contentmapLoader
