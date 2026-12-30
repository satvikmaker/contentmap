import { resolve } from 'node:path'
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
    unwatch?(paths: string | readonly string[]): void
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
  /** Dev only: each Astro collection's way to take a rebuild into its store. */
  collections: Map<string, Subscription>
  timer?: ReturnType<typeof setTimeout> | undefined
  /** Rebuilds, one after another. */
  rebuilding?: Promise<void>
  /** One of them is waiting for the build before it to end. */
  queued?: boolean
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

/**
 * Keep the watcher from files on their way into place.
 *
 * Generated files are written as `index.js.123.4.tmp` and renamed. For the
 * watcher that is a file to watch which is gone by then, and on Deno that ended
 * `astro dev`: "Cannot add property watcherUnusable".
 */
function unwatchTemporary(watcher: AstroLoaderContext['watcher'], config: ResolvedConfig): void {
  watcher?.unwatch?.(`${config.output.dir.replaceAll('\\', '/')}/**/*.tmp`)
}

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
      // runs from elsewhere, and contentmap looked for its config there. A
      // relative `root` or `config` starts from it too.
      const given = context.config?.root ?? '.'
      const project = typeof given === 'string' ? given : fileURLToPath(given)
      const options: BuilderOptions = {
        ...builderOptions,
        root: resolve(project, builderOptions.root ?? ''),
        // Drafts under `astro dev` only, as under `contentmap dev`.
        drafts: builderOptions.drafts ?? dev
      }
      // In dev every load() is a sync Astro asked for — a re-sync after the
      // content config changed, or a refresh — so it gets a build of its own.
      // Reusing the first one stored the same documents again, whatever had
      // changed on disk.
      const session = await acquire(
        options,
        dev || Boolean(context.refreshContextData),
        context.logger,
        context.refreshContextData,
        context.watcher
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
      const known = Object.keys(session.config.collections)
      if (!known.includes(name)) {
        throw new Error(
          `contentmap: no collection named "${name}". Known: ${known.join(', ') || '(none)'}`
        )
      }
      // It has never been built: a remote source is down, say, which was
      // reported. What Astro kept from the last time is the best there is.
      return
    }
    const entries: Parameters<AstroLoaderContext['store']['set']>[0][] = []
    for (const doc of documents as AnyDocument[]) {
      const meta = doc['_meta'] as { id: string } | undefined
      const id = meta?.id ?? String(doc['id'] ?? '')
      const data = await context.parseData({ id, data: doc })
      entries.push({ id, data, digest: context.generateDigest(JSON.stringify(doc, plain)) })
    }
    // Only now: Astro's schema may reject a document, and `astro dev` goes on
    // with what is in the store.
    context.store.clear()
    for (const entry of entries) context.store.set(entry)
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
  async function subscribe(
    context: AstroLoaderContext,
    session: Session,
    name: string
  ): Promise<void> {
    const watcher = context.watcher!
    session.collections.get(context.collection)?.off()
    const onEvent = (path: string): void => {
      const kind = classify(session, path)
      if (kind === undefined) return
      if (kind === 'config') session.reload = true
      schedule(session, context)
    }
    // Content, and files transforms read, can live outside the directory
    // Vite watches. The builder adds what it learns after each build through
    // `session.add`; a watcher Astro has just replaced gets everything again.
    // Tracked before listening: the watch handle is what classifies events.
    session.add = paths => watcher.add?.(paths)
    if (session.watched) session.add(session.watched.paths)
    else await track(session)
    const events = ['add', 'change', 'unlink'] as const
    for (const event of events) watcher.on(event, onEvent)
    session.collections.set(context.collection, {
      refresh: async result => {
        report(context, session, result)
        await store(context, session, name)
      },
      off: () => {
        for (const event of events) watcher.off?.(event, onEvent)
      }
    })
  }

  /** One rebuild for a burst of events, taken into every collection's store. */
  function schedule(session: Session, context: AstroLoaderContext): void {
    if (session.timer) clearTimeout(session.timer)
    session.timer = setTimeout(() => {
      session.timer = undefined
      // One that has not started yet will read this change too. Two saves
      // during a slow build used to wait for it side by side, and then each
      // built again.
      if (session.queued) return
      session.queued = true
      session.rebuilding = (session.rebuilding ?? Promise.resolve()).then(async () => {
        // One build at a time on a builder.
        await session.build.catch(() => undefined)
        session.queued = false
        await rebuild(session, context)
      })
    }, 50)
  }

  async function rebuild(session: Session, context: AstroLoaderContext): Promise<void> {
    const failed = (error: unknown): void =>
      context.logger.warn(`contentmap: rebuild failed: ${(error as Error).message}`)
    try {
      if (session.reload) {
        session.reload = false
        await renew(session)
        unwatchTemporary(context.watcher, session.config)
      }
      start(session)
      const result = await session.build
      for (const subscription of session.collections.values()) {
        // A collection that is gone from the config must not keep the ones
        // after it from their new content.
        await subscription.refresh(result).catch(failed)
      }
    } catch (error) {
      // A failed rebuild must not stop the next one; the next save is
      // usually the fix.
      failed(error)
    }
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
    logger: AstroLoaderContext['logger'],
    refresh?: Record<string, unknown>,
    watcher?: AstroLoaderContext['watcher']
  ): Promise<Session> {
    const probe = createBuilder(builderOptions)
    const config = await probe.resolve()
    key = config.configPath
    unwatchTemporary(watcher, config) // before the first build writes any

    const existing = sessions.get(config.configPath)
    // A session that includes drafts must never answer for a build without
    // them: `dev()` then `build()` in one process would publish them.
    if (existing && existing.config.drafts === config.drafts) {
      await probe.close()
      if (fresh && !existing.running) start(existing, refresh)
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
    start(session, refresh)
    await session.build.catch(() => undefined)
    return session
  }

  return loader
}

/**
 * For `JSON.stringify`, which Astro digests a document with: it throws on a
 * BigInt, and every Map and Set is the same empty object to it.
 */
function plain(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return String(value)
  return value instanceof Map || value instanceof Set ? [...value] : value
}

/**
 * Start a build. With the data of an Astro refresh it also fetches what a
 * remote collection's `revalidate` would have kept: somebody, a CMS webhook
 * say, has said that there is something new.
 */
function start(session: Session, refresh?: Record<string, unknown>): void {
  session.builds++
  session.running = true
  const { builder } = session
  const build = refresh ? builder.refreshContent({ context: refresh }) : builder.build()
  session.build = build.finally(() => {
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
 * Whether a changed path matters, and how: core's watcher decides.
 *
 * Vite's watcher reports the whole project. Reacting to the output directory,
 * Astro's own `.astro/`, or a file an `afterBuild` hook wrote would rebuild on
 * every build, forever. The loader kept a copy of core's rule, which could not
 * see the hook outputs, so a hook writing into a collection directory looped
 * (31 to 81 builds in 5 seconds) where `contentmap dev` built once. The
 * builder's watch handle applies the rule its own watcher does, hook outputs
 * included, so `astro dev` rebuilds on exactly what `contentmap dev` does.
 */
function classify(session: Session, path: string): 'config' | 'content' | undefined {
  return session.watched?.classify(path)
}

export default contentmapLoader
