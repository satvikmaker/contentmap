import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  BuildFailedError,
  ConfigError,
  createBuilder,
  findConfig,
  formatDiagnostics,
  type BuildResult,
  type Builder,
  type BuilderEvent,
  type BuilderOptions
} from 'contentmap'

interface CompilerLike {
  /** Set by `compiler.watch()` — `--watch`, webpack-dev-server — before the first compile. */
  watchMode?: boolean
  /** The directory webpack resolves the project's own paths from. */
  context?: string
  options?: {
    mode?: string
    resolve?: { alias?: AliasLike }
  }
  hooks: {
    /** Once per `compiler.run()`. Not for a watching compiler, nor a child one. */
    run?: { tapPromise(name: string, fn: () => Promise<void>): void }
    beforeCompile: { tapPromise(name: string, fn: () => Promise<void>): void }
    shutdown?: { tapPromise(name: string, fn: () => Promise<void>): void }
  }
}

/** Both forms webpack takes: a map, or a list of `{ name, alias }`. */
type AliasLike =
  | Record<string, string | false | string[]>
  | { name: string; alias: string | false | string[]; onlyModule?: boolean }[]

export interface WebpackPluginOptions extends BuilderOptions {
  /** Watch while webpack watches. Default true. */
  watch?: boolean
}

/**
 * webpack and Rspack plugin for contentmap.
 *
 * Provided for projects still on webpack. It is strictly a convenience: the CLI
 * produces identical output, and relying on a bundler plugin is what left
 * contentlayer unable to run at all once Turbopack arrived.
 */
interface Session {
  /** Its key among the sessions. */
  id: string
  started: Promise<void>
  builder: Builder
  /** Where the resolved config puts generated output. */
  generated?: string
  /** The compilers using it. The last one to close closes the builder. */
  compilers: Set<CompilerLike>
}

export class ContentmapWebpackPlugin {
  /**
   * Shared across instances, keyed by project.
   *
   * A webpack build constructs one compiler per target — node, edge and client
   * — so a per-instance guard still builds three times for one command. Keyed
   * rather than global because one process can build more than one project: a
   * monorepo build script would otherwise have the second project silently
   * reuse the first one's builder, and its generated alias.
   */
  static #sessions = new Map<string, Session>()

  /** Every compiler that has the plugin and is not closed, with its options. */
  static #open = new Map<CompilerLike, BuilderOptions>()

  readonly #options: WebpackPluginOptions

  constructor(options: WebpackPluginOptions = {}) {
    this.#options = options
  }

  apply(compiler: CompilerLike): void {
    const { watch = true, ...builderOptions } = this.#options

    ContentmapWebpackPlugin.#open.set(compiler, builderOptions)
    /** The session this compiler uses, from its first compile on. */
    let held: Session | undefined

    /** Let go of the session, and close its builder when nobody else has it. */
    const release = async (): Promise<void> => {
      const session = held
      held = undefined
      if (!session) return
      session.compilers.delete(compiler)
      if (session.compilers.size > 0) return
      const sessions = ContentmapWebpackPlugin.#sessions
      if (sessions.get(session.id) === session) sessions.delete(session.id)
      await session.builder.close()
    }

    compiler.hooks.run?.tapPromise('contentmap', async () => {
      // Holding one already, this is another `run()` of the same compiler, for
      // which the content may have changed. The compilers run beside it find a
      // new session under the id, or make it, and let go of the old one here.
      const sessions = ContentmapWebpackPlugin.#sessions
      if (held && sessions.get(held.id) === held) sessions.delete(held.id)
      await release()
    })

    compiler.hooks.beforeCompile.tapPromise('contentmap', async () => {
      const root = await projectRoot(builderOptions, compiler.context)
      const key = sessionKey(builderOptions, root)
      // Whether webpack is watching, not which mode it is in. `mode` stood
      // in for it, so `--mode development` passed invalid content with
      // exit 0, and `--watch --mode production` never rebuilt.
      const watching = compiler.watchMode === true
      // Drafts for a dev server or `--watch`, as under `contentmap dev`. A
      // bundle asked for in production mode has none, watched or not, nor has
      // one made beside it: both read the same generated files.
      const drafts = builderOptions.drafts ?? (watching && !(await isForProduction(key)))
      // Shared only by compilers that want the same of it. A production build
      // started while a dev server is open would ship what that built, drafts
      // and all, and pass on the invalid content a server only reports.
      const id = JSON.stringify([key, drafts, watching])
      let session = held ?? ContentmapWebpackPlugin.#sessions.get(id)
      if (!session) {
        const builder = createBuilder({ ...builderOptions, root, drafts })
        // Before the first build, so its warnings are reported too: a remote
        // collection served from its last fetch, and in watch mode a config
        // edit that failed to load or a rebuild that threw.
        builder.on(warnOnStderr)
        const created: Session = {
          builder,
          id,
          started: Promise.resolve(),
          compilers: new Set()
        }
        created.started = (async () => {
          // Ask the resolver where output actually goes rather than recomputing
          // the default. `output.dir` in the config, and a `root` relative to
          // the config rather than to cwd, both move it — and an alias pointing
          // at a directory that was never written fails as "Module not found",
          // naming nothing.
          created.generated = (await builder.resolve()).output.dir
          // Awaited, unlike contentlayer's fire-and-forget dev path, which is
          // why its first dev render could show stale or missing data.
          const result = await builder.build()
          // A one-off compile fails on exactly what makes `contentmap build`
          // exit 1; a watching one reports and keeps watching, as
          // `contentmap dev` does.
          if (result.errors > 0 && !watching) throw new BuildFailedError(result)
          // Warnings as well as errors, as `contentmap build` prints them.
          report(result)
          if (watch && watching) {
            // A late subscriber is replayed the first build, reported above.
            let live = false
            let told: string | undefined = created.generated
            builder.on(event => {
              if (!live || event.type !== 'build:end') return
              report(event.result)
              // webpack keeps the alias it first resolved with, and a plugin
              // cannot start it again: all there is to do is say so.
              const dir = builder.config?.output.dir
              if (dir === told) return
              told = dir
              if (dir !== created.generated) {
                process.stderr.write(
                  'contentmap: warning: `output.dir` changed. Start webpack again to use the new directory.\n'
                )
              }
            })
            live = true
            await builder.watch()
          }
        })()
        session = created
        ContentmapWebpackPlugin.#sessions.set(id, created)
      }
      held = session
      session.compilers.add(compiler)
      await session.started

      // Register the alias, as the Vite plugin and the Nuxt module do. webpack
      // does not read tsconfig paths, so without this every project repeats the
      // same resolve.alias by hand. Set here rather than in `apply` because the
      // location is only known once the config has been read, and beforeCompile
      // still precedes any module resolution.
      if (compiler.options && session.generated !== undefined) {
        const resolve = (compiler.options.resolve ??= {})
        const alias = (resolve.alias ??= {})
        // Set as a property on a list, it was not there for webpack.
        if (!Array.isArray(alias)) alias['contentmap/generated'] ??= session.generated
        else if (!alias.some(entry => entry.name === 'contentmap/generated')) {
          alias.push({ name: 'contentmap/generated', alias: session.generated })
        }
      }
    })

    compiler.hooks.shutdown?.tapPromise('contentmap', async () => {
      ContentmapWebpackPlugin.#open.delete(compiler)
      await release()
    })

    /** Whether a compiler of this project, this one included, is in production mode. */
    async function isForProduction(key: string): Promise<boolean> {
      for (const [other, options] of ContentmapWebpackPlugin.#open) {
        if (other.options?.mode !== 'production') continue
        const root = await projectRoot(options, other.context).catch(() => undefined)
        if (root !== undefined && sessionKey(options, root) === key) return true
      }
      return false
    }
  }
}

/**
 * The directory contentmap works from, unless `root` says otherwise: webpack's
 * `context`, which is what makes a webpack config work from any directory.
 *
 * Only where there is a config, though. A `context` of `src/` is as common,
 * with contentmap.config.ts beside the webpack config, and then it is the
 * directory webpack was started in, as it always was.
 */
async function projectRoot(options: BuilderOptions, context: string | undefined): Promise<string> {
  const started = process.cwd()
  if (options.root !== undefined) return resolve(options.root)
  const { config } = options
  const candidates = [...new Set([context ?? started, started])]
  for (const dir of candidates) {
    const found = config === undefined ? findConfig(dir) : stat(resolve(dir, config))
    if (
      await found.then(
        () => true,
        () => false
      )
    )
      return dir
  }
  // One that was named fails to load by that name, which says it better.
  if (config !== undefined) return candidates[0]!
  const [first, second] = candidates
  throw new ConfigError(
    `No contentmap config found in ${first}, webpack's \`context\`` +
      `${second === undefined ? '' : `, or in ${second}, where webpack was started`}. ` +
      "Create one, or tell the plugin where yours is: `new ContentmapWebpackPlugin({ root: '/path/to/project' })`."
  )
}

/**
 * Report the builder's warnings on stderr, where this adapter reports
 * diagnostics. They are what the builder says when it carries on degraded, and
 * were dropped: only `build:end` was read, so a broken config edit changed
 * nothing and said nothing.
 */
function warnOnStderr(event: BuilderEvent): void {
  if (event.type === 'log' && event.level === 'warn') {
    process.stderr.write(`contentmap: warning: ${event.message}\n`)
  }
}

/**
 * Identity of the project a compiler is building.
 *
 * Only the fields that can point at different content; anything else is either
 * irrelevant to which builder to share, or already reflected in the config the
 * builder resolves.
 */
function sessionKey(options: BuilderOptions, root: string): string {
  return JSON.stringify([root, options.config ?? '', options.outDir ?? ''])
}

/** A build's errors and warnings, in the CLI's format. Nothing when it had none. */
function report(result: BuildResult): void {
  const text = formatDiagnostics(result)
  if (text) process.stderr.write(`${text}\n`)
}

export default ContentmapWebpackPlugin
