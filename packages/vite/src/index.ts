import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainThread } from 'node:worker_threads'
import {
  BuildFailedError,
  ConfigError,
  createBuilder,
  findConfig,
  formatDiagnostics,
  type Builder,
  type BuilderEvent,
  type BuilderOptions,
  type BuildResult
} from 'contentmap'
import { slashed, within } from './paths.ts'

/**
 * Minimal structural types for the Vite objects we touch.
 *
 * Vite is an optional peer: this plugin should install without pulling a
 * particular major, and the surface used here has been stable across 5 to 8.
 */
interface ViteServerLike {
  watcher: { on(event: string, cb: (path: string) => void): void }
  /** Vite 6+. Absent on Vite 5, which has one graph and one channel. */
  environments?: Record<string, EnvironmentLike>
  moduleGraph?: ModuleGraphLike
  ws?: HotChannelLike
  hot?: HotChannelLike
  config?: { logger?: LoggerLike }
  restart?(): Promise<void>
}

/** One environment's slice of the dev server: its graph, its runner, its channel. */
interface EnvironmentLike {
  moduleGraph?: ModuleGraphLike
  runner?: { evaluatedModules?: EvaluatedModulesLike }
  hot?: HotChannelLike
}

interface ModuleGraphLike {
  fileToModulesMap?: Map<string, Set<unknown>>
  getModuleById?(id: string): unknown
  invalidateModule(mod: unknown, seen?: Set<unknown>, timestamp?: number, isHmr?: boolean): void
}

interface EvaluatedModulesLike {
  fileToModulesMap?: Map<string, Set<unknown>>
  getModuleById?(id: string): unknown
  invalidateModule(mod: unknown): void
}

interface HotChannelLike {
  send(payload: { type: string; path?: string }): void
}

interface LoggerLike {
  info(msg: string): void
  warn?(msg: string): void
  error?(msg: string): void
}

interface ResolvedViteConfig {
  root: string
  command: 'build' | 'serve'
  /** `watch` is set under `vite build --watch`, and null otherwise. */
  build?: { watch?: unknown }
  server?: { fs?: { allow?: string[] } }
  logger?: LoggerLike
}

/** What Vite passes a `config` hook beside the config. */
export interface ViteEnvLike {
  command: 'build' | 'serve'
  isPreview?: boolean | undefined
}

/**
 * Is this the server someone is writing content in front of?
 *
 * `command` alone does not say. `astro build` syncs its content through a
 * temporary Vite server, so "serve" means drafts in a production build, and
 * Vitest runs on a server too. NODE_ENV tells them apart: Vite defaults it
 * before any plugin runs, and Astro and Vitest set their own. `vite preview`
 * never gets here.
 */
function isDevServer(env: ViteEnvLike | undefined): boolean {
  return env?.command === 'serve' && process.env['NODE_ENV'] === 'development'
}

/**
 * Sessions are shared by project, but never between a build with drafts and
 * one without: the second would publish what the first included.
 *
 * Nor between different options. Vite restarts its server for an edit to
 * vite.config and starts the new one before it closes the old, which found the
 * old session: with a new `outDir`, imports pointed at a directory that
 * nothing had written to.
 */
function sessionKeyOf(
  config: { configPath: string; drafts: boolean; output: { dir: string } },
  options: BuilderOptions
): string {
  const { cacheDir, onValidationError } = options
  return JSON.stringify([
    config.configPath,
    config.drafts,
    config.output.dir,
    cacheDir,
    onValidationError
  ])
}

export interface ContentmapPluginOptions extends BuilderOptions {
  /**
   * Decide whether this Vite instance should run the build.
   *
   * Meta-frameworks invoke Vite more than once — SvelteKit evaluates its config
   * twice, and every framework using Vite 6 environments has one instance per
   * environment. Returning false disables the build while keeping the alias, so
   * imports still resolve.
   */
  isEnabled?: (config: ResolvedViteConfig) => boolean
  /** Log a line per rebuild. Default true. */
  logging?: boolean
}

/**
 * A file on its way into place: contentmap writes `index.js.123.4.tmp` and
 * renames it. For Vite's watcher that is a file to watch which is gone by
 * then, and on Deno that ended the dev server with "Cannot add property
 * watcherUnusable, object is not extensible".
 */
const TEMPORARY = /\.\d+\.\d+\.tmp$/

/**
 * What the `config` hook adds to the project's Vite config.
 *
 * Spelled out rather than `unknown`, which is not a Vite config: with it the
 * plugin was not a Vite `Plugin`, and on Vite 5, 6 and 7 the `vite.config.ts`
 * in the README failed `tsc`. Vite 8 takes nearly anything there, and is the
 * version the type tests run against.
 */
export interface ViteConfigAdditions {
  optimizeDeps: { exclude: string[] }
  resolve: { alias: Record<string, string> }
  server?: { watch: { ignored: RegExp[] } }
}

export interface VitePluginLike {
  name: string
  enforce?: 'pre' | 'post'
  sharedDuringBuild?: boolean
  config?: (config: unknown, env?: ViteEnvLike) => Promise<ViteConfigAdditions | undefined>
  configResolved?: (config: ResolvedViteConfig) => void | Promise<void>
  configureServer?: (server: ViteServerLike) => void | Promise<void>
  buildEnd?: () => void | Promise<void>
  closeWatcher?: () => void | Promise<void>
}

/**
 * Run contentmap from Vite.
 *
 * This plugin is a convenience, never a requirement: `contentmap build` produces
 * the same output, and CI diffs the two to keep that true. Contentlayer's only
 * working answer for Turbopack was running its CLI beside the dev server, and
 * that worked precisely because its CLI was independent.
 */
/**
 * Shared across plugin instances, keyed by config path.
 *
 * A closure is not enough: SvelteKit evaluates the whole Vite config twice,
 * which calls this factory twice and produces two independent instances. Only
 * module state spans them.
 */
const sessions = new Map<string, Session>()

interface Session {
  builder: Builder
  build: Promise<BuildResult>
  refs: number
  reported: boolean
  /** Dev only: the watchers the builder listens on. Undefined when it runs its own. */
  watching?: Promise<Relay | undefined>
}

/**
 * Tells the threads a build starts that its content is built.
 *
 * SvelteKit analyses and prerenders in worker threads that load the Vite
 * config again, and module state does not reach them: one `vite build` built
 * the content three times, and ran every `afterBuild` hook three times. A
 * thread gets a copy of the environment as it starts, so this is the process
 * and the session it built.
 */
const MARKER = '__CONTENTMAP_VITE_BUILT'

/** Builders already forwarding their warnings, so none is reported twice. */
const warned = new WeakSet<Builder>()

export function contentmap(options: ContentmapPluginOptions = {}): VitePluginLike {
  const { isEnabled, logging = true, ...builderOptions } = options
  let builder: Builder | undefined
  let generatedDir: string | undefined
  let sessionKey: string | undefined
  let enabled = true
  let previewing = false
  /** The session this instance holds a reference to. */
  let held: string | undefined
  /** Under `vite build --watch`, where one bundle ending is not the end. */
  let bundling = false
  /** Dev servers this instance is serving. Two while one of them restarts. */
  const servers: { environments: readonly unknown[]; stop: () => void }[] = []

  const plugin: VitePluginLike = {
    name: 'contentmap',
    enforce: 'pre',
    sharedDuringBuild: true,

    // `config` runs BEFORE `configResolved`, so the output directory has to be
    // discovered here. Returning an alias whose target is still undefined makes
    // Vite's alias plugin reject the whole config.
    async config(userConfig: unknown, env?: ViteEnvLike) {
      // `vite preview` serves a finished build and resolves no module. It
      // built the content again, hooks and all, and did not start where the
      // sources are not deployed beside the build.
      previewing = env?.isPreview === true
      if (previewing) return undefined
      const root =
        builderOptions.root ?? (userConfig as { root?: string } | undefined)?.root ?? process.cwd()
      const drafts = builderOptions.drafts ?? isDevServer(env)
      const probe = createBuilder({ ...builderOptions, root, drafts })
      await requireConfig(root, builderOptions)
      const resolved = await probe.resolve()
      generatedDir = resolved.output.dir
      sessionKey = sessionKeyOf(resolved, builderOptions)

      const existing = sessions.get(sessionKey)
      if (existing) {
        builder = existing.builder
        await probe.close()
      } else {
        builder = probe
      }

      // Returned even when the build is disabled: a disabled instance still has
      // to resolve the generated module, or imports fail in that environment.
      //
      // The runtime is aliased too. Generated modules import it by bare
      // specifier, which relies on `contentmap` being resolvable from the
      // application — true for a normal install, but not under a strict pnpm
      // layout where the app depends on this plugin and only transitively on
      // the core. Pointing at the copy this plugin already resolved removes
      // that dependency on hoisting.
      const alias: Record<string, string> = { 'contentmap/generated': generatedDir }
      const runtime = resolveRuntime()
      if (runtime) alias['contentmap/runtime'] = runtime

      // `watch: null` turns Vite's watcher off, and an object would turn it on.
      const server = (userConfig as { server?: { watch?: unknown } } | undefined)?.server
      return {
        optimizeDeps: { exclude: ['contentmap/generated', 'contentmap/runtime'] },
        resolve: { alias },
        ...(server?.watch === null ? {} : { server: { watch: { ignored: [TEMPORARY] } } })
      }
    },

    async configResolved(config: ResolvedViteConfig) {
      if (previewing) return
      enabled = isEnabled ? isEnabled(config) : true
      if (!builder || !sessionKey) {
        const root = builderOptions.root ?? config.root
        const drafts = builderOptions.drafts ?? isDevServer(config)
        builder = createBuilder({ ...builderOptions, root, drafts })
        await requireConfig(root, builderOptions)
        const resolved = await builder.resolve()
        generatedDir ??= resolved.output.dir
        sessionKey = sessionKeyOf(resolved, builderOptions)
      }

      // Patch, never replace. SvelteKit sets its own allow list, and
      // overwriting it makes the dev server return 403 for its own files.
      const outDir = generatedDir
      const fs = ((config.server ??= {}).fs ??= {})
      if (outDir && Array.isArray(fs.allow) && !fs.allow.includes(outDir)) {
        fs.allow.push(outDir)
      }

      if (!enabled) return
      if (!isMainThread && process.env[MARKER] === `${process.pid}:${sessionKey}`) {
        enabled = false
        return
      }

      // configResolved, not buildStart: buildStart fires once per environment.
      const key = sessionKey
      let session = sessions.get(key)
      if (!session) {
        // Once per builder, whichever instance creates the session. `on`
        // replays what was already emitted, so the first build's warnings
        // arrive too.
        if (!warned.has(builder)) {
          warned.add(builder)
          builder.on(warnings(config.logger))
        }
        session = { builder, build: builder.build(), refs: 0, reported: false }
      }
      sessions.set(key, session)
      if (held !== key) {
        // An inline plugin is this instance on both sides of a restart, and
        // may come back with another session than it had.
        await release()
        session.refs += 1
        held = key
      }
      const result = await session.build
      // `vite build` fails on exactly what makes `contentmap build` exit 1.
      // Without this an invalid document simply vanished from the site, and
      // the build reported success.
      // Watching, it is reported below and the next save can fix it, as under
      // `contentmap dev`.
      bundling = config.command === 'build' && Boolean(config.build?.watch)
      if (result.errors > 0 && config.command === 'build' && !bundling) {
        throw new BuildFailedError(result)
      }
      process.env[MARKER] = `${process.pid}:${key}`
      // Warnings as well as errors, as `contentmap build` prints them: a
      // misspelt key warned under the CLI and was silent under `vite build`.
      // Every environment awaits the same build; one report is enough.
      if (!session.reported) {
        session.reported = true
        report(config.logger, result)
      }
      if (bundling) await watchContent(session, config.logger)
    },

    async configureServer(server: ViteServerLike) {
      const session = sessionKey === undefined ? undefined : sessions.get(sessionKey)
      if (!enabled || !session) return
      const { builder } = session

      // Vite already watches the project. A second watcher doubles the handles
      // and delivers two events per edit. Vite 8's is still chokidar-shaped,
      // but a host that is not gets our own rather than a crash.
      const host = server.watcher as unknown as HostWatcher
      const usable = (['on', 'off', 'add', 'unwatch'] as const).every(
        m => typeof host[m] === 'function'
      )
      session.watching ??= (async () => {
        const relay = usable ? createRelay() : undefined
        await builder.watch(relay ? { watcher: relay.watcher as never } : {})
        return relay
      })()
      const relay = await session.watching
      const detach = usable ? relay?.attach(host) : undefined

      // A late subscriber is replayed the first build, whose errors
      // configResolved already reported. Only rebuilds from here are news.
      let live = false
      const unsubscribe = builder.on(event => {
        if (event.type !== 'build:end') return
        if (live) report(server.config?.logger, event.result)
        // The alias was read when the server started, and only a new server
        // reads it again. Until then every import leads to the directory the
        // config used to name, which nothing writes to any more.
        if (live && server.restart && builder.config?.output.dir !== generatedDir) {
          server.config?.logger?.info('contentmap: output.dir changed, restarting the server')
          void server.restart()
          return
        }
        if (event.result.errors === 0 && logging) {
          server.config?.logger?.info(
            `contentmap: ${event.result.documents} document(s) in ${Math.round(event.result.durationMs)}ms`
          )
        }
        // Not the replayed first build: nothing has been loaded yet, and the
        // environments' channels may not be listening.
        if (live) invalidate(server, generatedDir)
      })
      live = true

      servers.push({
        environments: Object.values(server.environments ?? {}),
        stop: () => {
          detach?.()
          unsubscribe()
        }
      })
    },

    async buildEnd(this: unknown) {
      // In dev this is a server closing, and Vite says so once per environment
      // of it. Vite 5 has no environments, and says so once.
      const environment = (this as { environment?: unknown } | undefined)?.environment
      const closing = servers.findIndex(
        server => environment === undefined || server.environments.includes(environment)
      )
      if (closing !== -1) servers.splice(closing, 1)[0]!.stop()
      // A restart starts the next server before it closes the last one. When
      // the plugin was passed inline, both are served by this one instance.
      if (servers.length > 0) return
      // `vite build --watch` says so after every bundle, and `closeWatcher`
      // when it is done.
      if (bundling) return
      await release()
    },

    async closeWatcher() {
      bundling = false
      await release()
    }
  }
  return plugin

  async function release(): Promise<void> {
    // Reference-counted, because Vite 6+ runs a build per environment and so
    // calls this more than once. Tearing the builder down on the first would
    // abort work the remaining environments are still doing.
    if (held === undefined) return
    const key = held
    held = undefined
    const session = sessions.get(key)
    if (!session) return
    session.refs -= 1
    if (session.refs > 0) return
    sessions.delete(key)
    await session.builder.close()
  }
}

/**
 * Rebuild content while `vite build --watch` runs.
 *
 * Vite watches the modules in the bundle, and the generated ones are among
 * them, so writing those is what starts the next bundle. Nothing rewrote
 * them: the first bundle closed the builder, and an edited post stayed as it
 * was until the command was run again.
 */
async function watchContent(session: Session, logger: LoggerLike | undefined): Promise<void> {
  session.watching ??= (async () => {
    // A late subscriber is replayed the first build, reported already.
    let live = false
    const started = session.builder.config?.output.dir
    let told = started
    session.builder.on(event => {
      if (!live || event.type !== 'build:end') return
      report(logger, event.result)
      // The alias was read when the build started, as in dev, and there is no
      // server here to start again.
      const dir = session.builder.config?.output.dir
      if (dir === told) return
      told = dir
      if (dir !== started) {
        warn(logger, '`output.dir` changed. Start `vite build` again to use the new directory.')
      }
    })
    live = true
    await session.builder.watch()
    return undefined
  })()
  await session.watching
}

/** The part of Vite's watcher the builder uses. */
interface HostWatcher {
  on(event: 'all', listener: WatchListener): unknown
  off(event: 'all', listener: WatchListener): unknown
  add(paths: string | readonly string[]): unknown
  unwatch(paths: string | readonly string[]): unknown
}

type WatchListener = (event: string, path: string) => void

interface Relay {
  /** What the builder is handed in place of a server's own watcher. */
  watcher: HostWatcher
  /** Take events from a server's watcher too, until the returned function is called. */
  attach(host: HostWatcher): () => void
}

/**
 * The watchers of every dev server showing this content, as one.
 *
 * The builder watches through one watcher for as long as it lives, and a
 * server's does not live that long: Vite restarts the server when its config
 * or an .env file changes, or on `r`, and closes the old watcher with it. The
 * builder was left listening to the closed one, so after any restart content
 * edits did nothing until `vite dev` was stopped and started again.
 */
function createRelay(): Relay {
  const listeners = new Set<WatchListener>()
  const hosts = new Set<HostWatcher>()
  // Everything asked for so far, for the servers that attach later.
  const watched = new Set<string>()
  const forward: WatchListener = (event, path) => {
    for (const listener of listeners) listener(event, path)
  }
  const watcher: HostWatcher = {
    on(_event, listener) {
      listeners.add(listener)
      return watcher
    },
    off(_event, listener) {
      listeners.delete(listener)
      return watcher
    },
    add(paths) {
      const added = typeof paths === 'string' ? [paths] : paths
      for (const path of added) watched.add(path)
      for (const host of hosts) host.add(added)
      return watcher
    },
    // The builder never unwatches on a host's watcher: the host may be
    // watching the same path for its own reasons.
    unwatch: () => watcher
  }
  return {
    watcher,
    attach(host) {
      hosts.add(host)
      host.add([...watched])
      host.on('all', forward)
      return () => {
        hosts.delete(host)
        host.off('all', forward)
      }
    }
  }
}

/**
 * Fail with something a Vite user can act on when there is no config to find.
 *
 * contentmap looks for its config in the root it is given, and only there: it
 * never walks up, so a monorepo parent's config is never picked up by
 * accident. Here that root is Vite's, so `root: 'src'` looks in src/, and the
 * error said to pass `--config`, a flag of a CLI the user is not running.
 *
 * The directory Vite was started from is checked, but only to say so: using a
 * config found there could be an unrelated one, such as a monorepo root's
 * when `vite --config apps/web/vite.config.ts` runs from the repository root.
 */
async function requireConfig(root: string, options: BuilderOptions): Promise<void> {
  if (options.config !== undefined) return
  const where = resolve(root)
  try {
    await findConfig(where)
    return
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
  }
  const started = process.cwd()
  const there =
    started !== where &&
    (await findConfig(started).then(
      () => true,
      () => false
    ))
  const owner = options.root === undefined ? "Vite's `root`" : 'the `root` option'
  const hint = there
    ? `There is one in ${started}, where Vite was started: pass \`contentmap({ root: '.' })\` to use it.`
    : "Create one there, or tell the plugin where yours is: `contentmap({ root: 'path/to/project' })`, " +
      "relative to where Vite was started, or `contentmap({ config: '/absolute/path/contentmap.config.ts' })`."
  throw new ConfigError(`No contentmap config found in ${where}, which is ${owner}. ${hint}`, hint)
}

/**
 * Forward the builder's warnings to where the host prints its own.
 *
 * They are what the builder says when it carries on in a degraded state: a
 * config edit that failed to load and was ignored, a rebuild that threw, a
 * remote collection served from its last successful fetch. Reading only
 * `build:end` left all three silent, so a broken config was saved, nothing
 * changed, and nothing said why. Deliberately not tied to `logging`, which
 * quiets the per-rebuild summary, not problems.
 */
function warnings(logger: LoggerLike | undefined) {
  return (event: BuilderEvent): void => {
    if (event.type === 'log' && event.level === 'warn') warn(logger, event.message)
  }
}

function warn(logger: LoggerLike | undefined, message: string): void {
  const text = `contentmap: ${message}`
  if (logger?.warn) logger.warn(text)
  else process.stderr.write(`${text}\n`)
}

/**
 * Print a build's errors and warnings where the host prints its own.
 *
 * These are the build's diagnostics, which `warnings` above never sees: the
 * builder reports them in the result, not as log events.
 */
function report(logger: LoggerLike | undefined, result: BuildResult): void {
  const text = formatDiagnostics(result)
  if (!text) return
  const print = result.errors > 0 ? logger?.error : (logger?.warn ?? logger?.error)
  if (print) print.call(logger, text)
  else process.stderr.write(`${text}\n`)
}

/**
 * Locate the runtime module this plugin's own `contentmap` resolves to.
 *
 * Returns undefined when it cannot be found, in which case the generated
 * module's bare import is left to the bundler — which is correct whenever the
 * application has `contentmap` installed directly.
 */
function resolveRuntime(): string | undefined {
  try {
    return fileURLToPath(import.meta.resolve('contentmap/runtime'))
  } catch {
    return undefined
  }
}

/**
 * Invalidate everything contentmap generated, and tell every runtime.
 *
 * Three things were wrong with the version this replaces, and a fake server
 * shaped by the same assumptions could not catch any of them (#2):
 *
 * - It invalidated `index.js` and nothing else. contentmap writes one module
 *   per document, and `load()`/`loadAll()` import those, so they stayed cached.
 * - It sent `full-reload` on `server.hot`, which is the client's channel. A
 *   module runner only re-executes on a reload sent down its own environment's
 *   channel, so SSR kept running the previous content until something else —
 *   usually Vite's own watcher seeing the output change — happened to clear it.
 *   Exclude the output from Vite's watcher and nothing ever did.
 * - It looked the barrel up as `${generatedDir}/index.js`. Vite's ids always use
 *   forward slashes; on Windows the output directory does not, so even the
 *   barrel never matched.
 *
 * Every module under the output directory is invalidated in every environment's
 * graph and runner, and every environment's own channel gets one reload — the
 * browser through the client's, each SSR runner through its own.
 */
function invalidate(server: ViteServerLike, generatedDir: string | undefined): void {
  if (!generatedDir) return
  const inside = within(generatedDir)
  const barrel = `${slashed(generatedDir)}/index.js`
  const timestamp = Date.now()
  const channels = new Set<HotChannelLike>()

  const environments = Object.values(server.environments ?? {})
  for (const environment of environments) {
    const graph = environment.moduleGraph
    if (graph) {
      const seen = new Set<unknown>()
      for (const mod of modulesWithin(graph, inside, barrel)) {
        graph.invalidateModule(mod, seen, timestamp, true)
      }
    }
    const evaluated = environment.runner?.evaluatedModules
    if (evaluated) {
      for (const mod of modulesWithin(evaluated, inside, barrel)) evaluated.invalidateModule(mod)
    }
    if (environment.hot) channels.add(environment.hot)
  }

  // Vite 5: one graph serves client and SSR alike.
  if (environments.length === 0 && server.moduleGraph) {
    const graph = server.moduleGraph
    const seen = new Set<unknown>()
    for (const mod of modulesWithin(graph, inside, barrel)) {
      graph.invalidateModule(mod, seen, timestamp, true)
    }
  }

  // `server.hot` is the client's channel under an older name, so it is only
  // the fallback for a server with no client environment — Vite 5. From Vite
  // 7 it is the very same object, but in Vite 6 it is a separate wrapper whose
  // `send` is the same websocket's, and sending on both reloaded the browser
  // twice per edit. Deduplicating by object identity cannot see that.
  if (!server.environments?.['client']?.hot) {
    const client = server.hot ?? server.ws
    if (client) channels.add(client)
  }
  for (const channel of channels) channel.send({ type: 'full-reload', path: '*' })
}

/** The cached modules whose file is inside the output directory. */
function modulesWithin(
  graph: { fileToModulesMap?: Map<string, Set<unknown>>; getModuleById?(id: string): unknown },
  inside: (file: string) => boolean,
  barrel: string
): unknown[] {
  if (!graph.fileToModulesMap) {
    // A host without the file map gets what it got before: the barrel.
    const mod = graph.getModuleById?.(barrel)
    return mod ? [mod] : []
  }
  const found: unknown[] = []
  for (const [file, mods] of graph.fileToModulesMap) {
    if (inside(file)) found.push(...mods)
  }
  return found
}

export default contentmap
