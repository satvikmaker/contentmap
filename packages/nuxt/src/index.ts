import { resolve } from 'node:path'
import {
  BuildFailedError,
  createBuilder,
  formatDiagnostics,
  type BuildResult,
  type Builder,
  type BuilderEvent,
  type BuilderOptions
} from 'contentmap'

/**
 * The part of a tsconfig that gets the alias. Its paths are only copied, and
 * Nuxt allows more in them than TypeScript does, so what they hold is left
 * open: asking for `string[]` made this no module of Nuxt's.
 */
interface TsConfigLike {
  compilerOptions?: { paths?: Record<string, unknown> }
}

/**
 * Structural types for the Nuxt objects used here.
 *
 * Nuxt is an optional peer, so this module installs without pulling a major.
 */
export interface NuxtLike {
  options: {
    rootDir: string
    alias: Record<string, string>
    /** True under `nuxt dev`. */
    dev?: boolean
    /** True during `nuxt prepare`: generate types, build nothing. */
    _prepare?: boolean
    nitro: { typescript?: { tsConfig?: TsConfigLike }; externals?: { inline?: unknown[] } }
    typescript?: { tsConfig?: TsConfigLike }
  }
  hook(name: string, cb: (...args: never[]) => unknown): void
  callHook?(name: 'restart'): unknown
}

export interface NuxtModuleOptions extends BuilderOptions {
  /** Watch in dev. Default true. */
  watch?: boolean
}

/**
 * Nuxt module for contentmap.
 *
 * Nuxt needs a module rather than a bare Vite plugin: a plugin gets no access
 * to the virtual filesystem, no way to register types, and no path into Nitro.
 * Nothing else in this space supports Nuxt at all — the request has been open
 * on content-collections since January 2024.
 */
/**
 * Module metadata, in the shape `@nuxt/kit` produces.
 *
 * A type and not an interface: Nuxt's own has an index signature, which no
 * interface without one is assignable to.
 */
export type ModuleMeta = {
  name: string
  configKey: string
}

/**
 * Nuxt requires a module to be a *function*, and rejects a plain object with
 * "The Nuxt module @contentmap/nuxt is not a function". `setup` and `meta` stay
 * on it so the module can also be driven directly.
 */
export interface ContentmapNuxtModule {
  (inlineOptions: NuxtModuleOptions | undefined, nuxt: NuxtLike): Promise<void>
  /**
   * A promise, as Nuxt's own type has it: without that, a module passed in
   * code failed the type check of nuxt.config.ts. Its fields can be read off
   * it directly too, as when this returned the metadata itself.
   */
  getMeta(): Promise<ModuleMeta> & ModuleMeta
  meta: ModuleMeta
  setup(moduleOptions: NuxtModuleOptions | undefined, nuxt: NuxtLike): Promise<void>
}

export function contentmapModule(options: NuxtModuleOptions = {}): ContentmapNuxtModule {
  const meta: ModuleMeta = { name: 'contentmap', configKey: 'contentmap' }
  const self = ((inlineOptions, nuxt) => self.setup(inlineOptions, nuxt)) as ContentmapNuxtModule
  self.meta = meta
  self.getMeta = () => Object.assign(Promise.resolve(meta), meta)
  Object.assign(self, {
    meta,
    async setup(moduleOptions: NuxtModuleOptions | undefined, nuxt: NuxtLike): Promise<void> {
      // The configKey is only read for us by `defineNuxtModule`, and depending
      // on @nuxt/kit for that would put a framework in the dependency tree of
      // a package whose whole argument is not needing one. Precedence runs
      // config key, then inline options, then the factory argument — each more
      // specific than the last.
      // Cast at the one site that needs it. An index signature on NuxtLike
      // would silence typos in every other `nuxt.options.x` we touch.
      const fromConfigKey = ((nuxt.options as Record<string, unknown>)[meta.configKey] ??
        {}) as NuxtModuleOptions
      const { watch = true, ...builderOptions } = { ...fromConfigKey, ...moduleOptions, ...options }
      const builder: Builder = createBuilder({
        ...builderOptions,
        // Nuxt's directory, which is not the current one in `nuxt build
        // apps/web`. A relative `root` starts from it, as `config` does.
        root: resolve(nuxt.options.rootDir, builderOptions.root ?? ''),
        // Drafts under `nuxt dev` only, as under `contentmap dev`.
        drafts: builderOptions.drafts ?? nuxt.options.dev === true
      })
      // Before the first build, so its warnings are reported too: a remote
      // collection served from its last fetch, and in watch mode a config
      // edit that failed to load or a rebuild that threw.
      builder.on(warnOnStderr)
      const config = await builder.resolve()
      const generated = config.output.dir

      nuxt.options.alias['contentmap/generated'] = generated

      // Nitro type-checks separately from the app, so registering the path in
      // the Nuxt tsconfig alone leaves server routes unable to resolve it.
      const paths = { 'contentmap/generated': [generated] }
      const app = (nuxt.options.typescript ??= {})
      const appTs = (app.tsConfig ??= {})
      const appCompiler = (appTs.compilerOptions ??= {})
      appCompiler.paths = { ...appCompiler.paths, ...paths }

      const nitroTs = (nuxt.options.nitro.typescript ??= {})
      const nitroConfig = (nitroTs.tsConfig ??= {})
      const nitroCompiler = (nitroConfig.compilerOptions ??= {})
      nitroCompiler.paths = { ...nitroCompiler.paths, ...paths }

      // In dev Nitro bundles what is under `server/` and imports the rest from
      // disk, unwatched and once per process. A server route kept the content
      // it had at startup, where the pages, which Vite serves, showed edits.
      const externals = (nuxt.options.nitro.externals ??= {})
      externals.inline = [...(externals.inline ?? []), generated]

      const result = await builder.build()
      // `nuxt build` fails on exactly what makes `contentmap build` exit 1.
      // `nuxt prepare` only generates types — failing it would break every
      // install that runs it — and dev reports and carries on, as
      // `contentmap dev` does.
      if (result.errors > 0 && !nuxt.options.dev && !nuxt.options._prepare) {
        await builder.close()
        throw new BuildFailedError(result)
      }
      // Warnings as well as errors, as `contentmap build` prints them.
      report(result)

      // `nuxt prepare` exists to produce types without building. Starting a
      // watcher there leaves the command hanging.
      if (nuxt.options._prepare) {
        await builder.close()
        return
      }

      // Only under `nuxt dev`. Checking `watch` alone, which defaults to true,
      // had `nuxt build` watch the content for as long as the process lived.
      if (watch && nuxt.options.dev) {
        nuxt.hook('close', (async () => {
          await builder.close()
        }) as never)
        // A late subscriber is replayed the first build, reported above.
        let live = false
        builder.on(event => {
          if (!live || event.type !== 'build:end') return
          report(event.result)
          // Nuxt read the alias when it started. Until it does again every
          // import leads to the directory the config used to name.
          if (builder.config?.output.dir !== generated) void nuxt.callHook?.('restart')
        })
        live = true
        await builder.watch()
      } else {
        await builder.close()
      }
    }
  })
  return self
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
 * The default export has to BE the module, not a factory that returns one.
 *
 * `modules: ['@contentmap/nuxt']` makes Nuxt import this and use it directly.
 * When it was `contentmapModule` itself, Nuxt called it as the module — with
 * `(inlineOptions, nuxt)` — took the object it returned, and discarded it, so
 * `setup` never ran: no content built, no alias registered, and a build that
 * failed on an unresolvable import rather than on anything that named the
 * cause. Every unit test passed, because they call `contentmapModule().setup()`
 * by hand. Only a real `nuxt build` exercises the registration path.
 *
 * `modules: [contentmapModule({ ... })]` still works for passing options in
 * code rather than through the `contentmap` config key.
 */
const module: ContentmapNuxtModule = contentmapModule()
export default module

/** A build's errors and warnings, in the CLI's format. Nothing when it had none. */
function report(result: BuildResult): void {
  const text = formatDiagnostics(result)
  if (text) process.stderr.write(`${text}\n`)
}
