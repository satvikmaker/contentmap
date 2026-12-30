import { createRequire } from 'node:module'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainThread } from 'node:worker_threads'
import {
  BuildFailedError,
  createBuilder,
  formatDiagnostics,
  type BuildResult,
  type BuilderOptions
} from 'contentmap'

export interface NextPluginOptions extends BuilderOptions {
  /** Watch during `next dev`. Default true. */
  watch?: boolean
  /** Print a line per build. Default true. */
  logging?: boolean
}

/** Whatever shape the user's next.config exports. */
export type NextConfigLike = Record<string, unknown>

/**
 * Module-scoped, so the guard survives Next re-importing this module.
 *
 * `next dev` forks a child that re-evaluates next.config, and webpack builds
 * evaluate it once per compiler (node, edge, client). Without a guard the
 * content build runs three times for one command.
 */
const started = new Map<string, Promise<BuildResult>>()

/**
 * `<pid>:<key>` of the process that built, in the environment Next hands its
 * workers.
 *
 * `next build` evaluates next.config again in every worker it starts: child
 * processes under webpack, a worker thread under Turbopack. A module-scoped
 * guard spans neither, so each one built the content again and ran
 * `afterBuild` again. Next copies whatever next.config set in `process.env`
 * into the environment of those workers, so a worker can tell the process
 * that started it already did the work.
 */
const MARKER = 'CONTENTMAP_NEXT_BUILD'

/** The options that process built with, beside its marker. */
const OPTIONS = 'CONTENTMAP_NEXT_OPTIONS'

/**
 * Run contentmap alongside Next.
 *
 * A config wrapper rather than a bundler plugin, and that is the whole design.
 * Next 16 makes Turbopack the default, Turbopack supports no webpack plugins,
 * and `webpack()` in next.config now hard-fails there. Doing the work while the
 * config module evaluates means Turbopack, webpack and whatever replaces them
 * all behave identically, because none of them are involved.
 *
 * Generated output resolves through `tsconfig.json` `paths`, which Turbopack
 * reads. That is the only resolution mechanism common to every Next bundler.
 *
 * Returns a thenable: `await`ing it blocks until the first build has been
 * written. A plugin that copies the config copies the `then` too, so the
 * order plugins wrap in does not matter.
 */
export function withContentmap<C extends (...args: never[]) => unknown>(
  nextConfig: C,
  options?: NextPluginOptions
): (...args: Parameters<C>) => Promise<Awaited<ReturnType<C>>>
export function withContentmap<C extends object>(
  nextConfig: Promise<C>,
  options?: NextPluginOptions
): PromiseLike<C>
export function withContentmap<C extends object = {}>(
  nextConfig?: C,
  options?: NextPluginOptions
): C & PromiseLike<C>
/**
 * Generic over the config, so it accepts what the project already has. The
 * parameter was `Record<string, unknown>`, which an interface is not
 * assignable to, so create-next-app's `const nextConfig: NextConfig` failed
 * `next build`'s type check the moment it was wrapped.
 *
 * A function config — `(phase, { defaultConfig }) => config` — is wrapped
 * rather than spread: spreading a function copies nothing, so the whole
 * config was silently dropped.
 */
export function withContentmap(nextConfig: object = {}, options: NextPluginOptions = {}): unknown {
  const { watch = true, logging = true, ...given } = options
  // Next does not change directory: `next build apps/web` from the repository
  // root runs here with the root as cwd, where there is no contentmap config.
  // A `root` or `config` given as a relative path starts from the project
  // too, or it means one thing in apps/web and another in the root.
  const root = resolve(projectDirectory(), given.root ?? '')
  const builderOptions: BuilderOptions = { ...given, root }
  const key = given.config === undefined ? root : resolve(root, given.config)

  const optionsText = JSON.stringify(options)
  const ready = shouldRun(key, optionsText)
    ? (started.get(key) ??
      (() => {
        // Before anything is awaited: Next takes what next.config set in the
        // environment once the module has evaluated, and passes it on.
        process.env[MARKER] = `${process.pid}:${key}`
        process.env[OPTIONS] = optionsText
        const promise = run(builderOptions, { watch, logging })
        // Marked handled so a config nobody awaits cannot crash the process
        // with an unhandled rejection. Next awaits it, and sees the failure.
        promise.catch(() => undefined)
        started.set(key, promise)
        return promise
      })())
    : Promise.resolve(undefined)

  if (typeof nextConfig === 'function') {
    const config = nextConfig as (...args: unknown[]) => unknown
    // Next calls it with (phase, { defaultConfig }) and awaits the result.
    return async (...args: unknown[]) => {
      await ready
      return await config(...args)
    }
  }

  // A promise of a config, from a plugin that is async, or a config that is
  // already wrapped. Spreading the first copies nothing, so Next ran with
  // none of the project's settings; the `then` below replaces that of the
  // second, and the build it stood for went unawaited, errors and all.
  const awaited =
    typeof (nextConfig as { then?: unknown }).then === 'function'
      ? Promise.resolve(nextConfig as PromiseLike<NextConfigLike>)
      : undefined
  // It can reject while the content is still building; see `ready`.
  awaited?.catch(() => undefined)

  // Enumerable, so it survives the plugins that copy a config. `@next/mdx`
  // returns `{ ...config, webpack }` and `@next/bundle-analyzer` uses
  // `Object.assign`; both left a non-enumerable `then` behind, so with
  // `withMDX(withContentmap(config))` Next stopped waiting for the first
  // build, and a build that failed no longer failed `next build`. It resolves
  // to the object it is called on, minus itself, so what those plugins added
  // reaches Next, and Next never sees a `then` key.
  return {
    ...nextConfig,
    then(
      this: unknown,
      onFulfilled?: (value: NextConfigLike) => unknown,
      onRejected?: (reason: unknown) => unknown
    ) {
      const self = typeof this === 'object' && this !== null ? this : nextConfig
      return Promise.resolve(ready)
        .then(async () => {
          const { then: _then, ...clean } = { ...self } as Record<string, unknown>
          return { ...(await awaited), ...clean }
        })
        .then(onFulfilled, onRejected)
    }
  }
}

/** Next's config file names, and the name it gives a transpiled next.config.ts. */
const CONFIG_FILE = /^next\.config\.(?:[cm]?[jt]s|compiled\.js)$/

/**
 * The directory of the next.config that called `withContentmap`, which is the
 * project Next is building. `process.cwd()` when it cannot be told.
 *
 * Next never says which directory it is building, not even to a function
 * config, so it is read off the call: the caller's frame names the file Next
 * loaded — next.config.mjs as a file URL, next.config.ts under the name Next
 * compiles it to, or the source itself when Node strips the types.
 *
 * The outermost such frame: an app's next.config may call into one that a
 * monorepo shares between its apps, and Next loaded the app's.
 */
function projectDirectory(): string {
  const prepare = Error.prepareStackTrace
  const limit = Error.stackTraceLimit
  let frames: NodeJS.CallSite[] = []
  try {
    Error.prepareStackTrace = (_error, stack) => stack
    Error.stackTraceLimit = 50
    const holder: { stack?: unknown } = {}
    Error.captureStackTrace(holder, withContentmap)
    // Read inside the try: V8 formats the stack when it is first read.
    frames = Array.isArray(holder.stack) ? (holder.stack as NodeJS.CallSite[]) : []
  } finally {
    Error.prepareStackTrace = prepare
    Error.stackTraceLimit = limit
  }
  for (const frame of frames.reverse()) {
    const name = frame.getFileName()
    if (!name) continue
    const file = name.startsWith('file:') ? fileURLToPath(name) : name
    if (CONFIG_FILE.test(basename(file))) return dirname(file)
  }
  return process.cwd()
}

/**
 * Should this process build?
 *
 * Deliberately NOT by looking for `dev` in argv. Next 16 runs `next dev` by
 * forking `next-start`, which never sees the original arguments — the recipe
 * velite documents is broken there for exactly this reason.
 *
 * `next start` serves an existing build and must not rebuild. A child whose
 * parent has already exited (ppid 1) is the orphan Next leaves behind, and
 * would otherwise build a second time.
 *
 * The parent id alone does not make an orphan. In a container `next dev` can
 * be process 1 itself, and so can an init or a supervisor that started a
 * custom server: their children have ppid 1 from the start, and content was
 * never built. Next forks its dev server with an IPC channel, which closes
 * when the parent exits, so an orphan is a child whose channel is gone.
 */
function shouldRun(key: string, options: string): boolean {
  const command = process.argv.slice(2).find(arg => !arg.startsWith('-'))
  if (command === 'start' || isCustomServer()) return false
  const isDev = process.env['NODE_ENV'] === 'development'
  const orphan = process.ppid === 1 && process.send !== undefined && !process.connected
  if (isDev && orphan) return false
  // A worker of a process that built this project already: a child process
  // of it, or a thread in it. Only the direct parent counts, since a marker
  // left by anything further up is not this build's.
  const marker = process.env[MARKER]
  if (
    marker === `${process.ppid}:${key}` ||
    (!isMainThread && marker === `${process.pid}:${key}`)
  ) {
    // Anything this worker starts in turn is covered too.
    process.env[MARKER] = `${process.pid}:${key}`
    // Next 13 to 15 restart the server for an edit to next.config, but not
    // the process above it, which is the one that builds and watches. Building
    // here as well would have two watchers write one directory by turns.
    if (isDev && process.env[OPTIONS] !== options) {
      process.env[OPTIONS] = options
      process.stderr.write(
        'contentmap: warning: the options of withContentmap changed. ' +
          'To apply them, stop `next dev` and start it again.\n'
      )
    }
    return false
  }
  return true
}

/**
 * Is this a server of the project's own, `node server.js`, serving a build?
 *
 * It is `next start` without the argument that says so. Content was built
 * again on every start, and where the sources are not deployed beside the
 * build, or one of them is invalid, the server never came up.
 *
 * What Next has loaded tells it from `next build`: the server's entry, and
 * not the compiler's. A program that calls the build itself has loaded that.
 */
function isCustomServer(): boolean {
  if (process.env['NODE_ENV'] !== 'production') return false
  const posix = (path: string): string => path.replaceAll('\\', '/')
  if (posix(process.argv[1] ?? '').includes('/next/dist/')) return false
  const loaded = Object.keys(createRequire(import.meta.url).cache ?? {}).map(posix)
  const has = (file: string): boolean => loaded.some(path => path.endsWith(`/next/dist/${file}`))
  return has('server/next.js') && !has('build/index.js')
}

async function run(
  builderOptions: BuilderOptions,
  { watch, logging }: { watch: boolean; logging: boolean }
): Promise<BuildResult> {
  const dev = process.env['NODE_ENV'] === 'development'
  // Drafts under `next dev` only, as under `contentmap dev`.
  const builder = createBuilder({ ...builderOptions, drafts: builderOptions.drafts ?? dev })
  builder.on(event => {
    // Warnings are what the builder says when it carries on degraded: a config
    // edit that failed to load, a rebuild that threw, a remote collection
    // served from its last fetch. Reported in dev and production alike, and
    // regardless of `logging`, which quiets the summary rather than problems.
    if (event.type === 'log') {
      if (event.level === 'warn') process.stderr.write(`contentmap: warning: ${event.message}\n`)
      return
    }
    if (event.type !== 'build:end') return
    const { result } = event
    // A failed production build throws below instead, with the same report.
    if (result.errors > 0 && !dev) return
    // Warnings too, as `contentmap build` prints them: a misspelt key that
    // the CLI warns about was silent under `next build` and `next dev`.
    const report = formatDiagnostics(result)
    if (report) process.stderr.write(`${report}\n`)
    if (result.errors === 0 && logging) {
      const { found, included } = result.drafts
      const drafts = found === 0 ? '' : `, ${found} draft(s) ${included ? 'included' : 'left out'}`
      process.stderr.write(
        `contentmap: ${result.documents} document(s)${drafts} in ${Math.round(result.durationMs)}ms\n`
      )
    }
  })

  const result = await builder.build()
  if (result.errors > 0 && !dev) {
    // `next build` fails on exactly what makes `contentmap build` exit 1.
    // Without this an invalid document simply vanished from the site.
    await builder.close()
    throw new BuildFailedError(result)
  }

  if (watch && dev) {
    // Nothing to close on a signal: the watcher ends with the process.
    await builder.watch()
  } else {
    await builder.close()
  }
  return result
}

export default withContentmap
