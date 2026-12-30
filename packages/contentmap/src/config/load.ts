import { readFile, realpath, stat } from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ModuleCache } from 'jiti'
import { cacheKey, digest as digestOf } from '../utils/digest.ts'

/**
 * Error codes Node raises when it cannot handle a TypeScript file itself.
 *
 * `e instanceof SyntaxError` is load-bearing and easy to omit: when the nearest
 * package.json lacks `"type":"module"`, Node treats a .ts file as CJS and
 * throws a bare SyntaxError with NO `.code`. Most published examples check
 * codes only, so their fallback never fires and the build simply crashes.
 */
const RECOVERABLE = new Set([
  'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'ERR_REQUIRE_ESM',
  'ERR_MODULE_NOT_FOUND'
])

function isRecoverable(e: unknown): boolean {
  if (e instanceof SyntaxError) return true
  const code: unknown = (e as { code?: unknown } | null)?.code
  return typeof code === 'string' && RECOVERABLE.has(code)
}

export interface LoadedModule {
  value: unknown
  /** Files whose change should trigger a config reload. */
  deps: string[]
  digest: string
  loader: 'native' | 'jiti'
}

/**
 * Import a TS/JS module, preferring Node's own type stripping and falling back
 * to jiti. jiti's 1.5MB babel blob is lazily loaded, so the happy path never
 * touches it. We deliberately avoid esbuild here: velite and content-collections
 * both pay an 11MB dependency plus a per-platform binary — which breaks in
 * multi-arch Docker and read-only node_modules — purely to get a dependency
 * graph we can obtain by scanning relative imports.
 */
/**
 * A dynamic import the bundler cannot see, used only to escape one specific
 * failure.
 *
 * Vite's SSR transform rewrites a plain `import()` into its module-runner
 * shim. That is usually harmless and even useful, but Astro syncs content
 * after tearing the runner down, so resolving the user's config through it
 * fails with "Vite module runner has been closed". The condition needs
 * contentmap to be processed rather than externalised — a linked workspace
 * package, or an explicit `ssr.noExternal`.
 *
 * A dynamic import inside `new Function` is opaque to static analysis, so no
 * bundler touches it. It is not the default path: code compiled this way runs
 * in the realm's own scope, and a vm context with no `importModuleDynamically`
 * hook rejects every dynamic import in it. Vitest runs modules exactly that
 * way, so making this the default traded an Astro bug for a broken test suite.
 * Build-time only, and absent from the runtime package that ships to clients —
 * that one contains no eval at all.
 */
const compiledImport: ((specifier: string) => Promise<unknown>) | undefined = (() => {
  try {
    return new Function('u', 'return import(u)') as (s: string) => Promise<unknown>
  } catch {
    return undefined // a CSP forbidding `new Function`
  }
})()

/** The bundler's module graph is gone, not the user's config being wrong. */
function isDeadModuleRunner(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message
  return typeof message === 'string' && message.includes('module runner has been closed')
}

/**
 * Content each local file had when the runtime's ESM loader first evaluated it.
 *
 * Only the config's own URL carries a digest, and Bun ignores that. Node caches every module it
 * imports by URL for the life of the process, so once `schema.ts` had been
 * evaluated, a reload after editing it re-ran the new config against the old
 * schema: the watcher logged "config changed, reloading" and nothing changed.
 */
const evaluated = new Map<string, string>()

/** The project's own files a config imports, whether or not it can be loaded. */
export async function importsOf(path: string): Promise<string[]> {
  const graph = await scanDeps(path, await readOrEmpty(path))
  return [...graph.keys()].filter(file => file !== path)
}

export async function loadModule(path: string): Promise<LoadedModule> {
  const abs = isAbsolute(path) ? path : resolve(path)
  const source = await readFile(abs, 'utf8')
  const graph = await scanDeps(abs, source)
  const deps = [...graph.keys()].filter(file => file !== abs).sort()
  const contents = await Promise.all(deps.map(readOrEmpty))
  const digest = cacheKey(source, ...contents)
  const depDigests = contents.map(content => cacheKey(content))

  // The digest, not Date.now() and not mtimeMs. Date.now() leaks a module into
  // Node's ESM registry on every reload and grows memory monotonically. mtimeMs
  // looks like the careful answer and is not: two writes inside the same
  // millisecond are ordinary while editing, and on a fast machine they produce
  // the same URL, so the stale module is served and the config change is
  // simply invisible. That failed two config-reload tests on CI and passed
  // locally. Keying on content gets both properties — an edit always busts, and
  // identical content always reuses the same module.
  const url = `${pathToFileURL(abs).href}?t=${digest}`

  // What the runtime holds by path alone. Bun ignores a URL's query, so there
  // the config is held like its dependencies: `contentmap dev` on Bun logged
  // "config changed, reloading" and rebuilt with the config as it was.
  const held = deps.map((dep, i): [string, string] => [dep, depDigests[i]!])
  if (process.versions['bun'] !== undefined) held.push([abs, cacheKey(source)])

  // A module already held in a different version cannot be re-imported
  // natively, so that load goes through jiti without its module cache.
  // Unchanged modules, the common case, stay native.
  const outdated = new Set(
    held
      .filter(([file, now]) => evaluated.has(file) && evaluated.get(file) !== now)
      .map(([file]) => file)
  )
  const native = (mod: unknown): LoadedModule => {
    for (const [file, now] of held) if (!evaluated.has(file)) evaluated.set(file, now)
    return { value: unwrap(mod), deps, digest, loader: 'native' }
  }

  if (outdated.size === 0) {
    try {
      // The config is meant to be loaded by URL; @vite-ignore stops Vite, when it
      // bundles this file into an Astro or SSR build, warning that it can't.
      return native(await withoutTypelessWarning(() => import(/* @vite-ignore */ url)))
    } catch (error) {
      // Retry outside the bundler's graph before deciding anything is wrong
      // with the config. Only for a runner that has already shut down: any
      // other failure is the real answer and retrying it just produces a
      // second, more confusing error.
      if (isDeadModuleRunner(error) && compiledImport !== undefined) {
        const load = compiledImport
        return native(await withoutTypelessWarning(() => load(url)))
      }
      if (!isRecoverable(error)) throw error
    }
  }
  const { createJiti } = await import('jiti')
  // No module cache: jiti shares Node's CommonJS cache otherwise, which would
  // serve an edited dependency stale exactly as the ESM cache does.
  //
  // tryNative off, because jiti turns it on whenever it detects Bun: it then
  // hands the import straight back to Bun's loader, whose registry still holds
  // the old dependency. Under `contentmap dev` on Bun, editing a file the config
  // imported logged "config changed, reloading" and rebuilt with the old code.
  const jiti = createJiti(import.meta.url, {
    tsconfigPaths: true,
    interopDefault: true,
    moduleCache: false,
    tryNative: false
  })
  // jiti compiles TypeScript itself, but hands plain JavaScript back to the
  // runtime, whose registry still has the old module: after an edit to a
  // `plugin.js` the config imports, the reload ran the old plugin. So those
  // are compiled here, before what imports them, into the cache that jiti
  // looks in first. What imports an outdated file is outdated as well.
  //
  // JSON it reads with `require`, which keeps files too.
  const { cache: required } = createRequire(import.meta.url)
  for (const file of deps) delete required[file]
  const cache = moduleCache()
  const sources = new Map([[abs, source], ...deps.map((dep, i) => [dep, contents[i]!] as const)])
  for (const [file, imports] of graph) {
    if (imports.some(dep => outdated.has(dep))) outdated.add(file)
    if (file === abs || !outdated.has(file) || !PLAIN_JS_RE.test(file)) continue
    await jiti.evalModule(sources.get(file)!, {
      filename: file,
      cache,
      async: true,
      forceTranspile: true
    })
  }
  const mod: unknown = await jiti.evalModule(source, {
    filename: abs,
    cache,
    async: true,
    ...(outdated.has(abs) && PLAIN_JS_RE.test(abs) ? { forceTranspile: true } : {})
  })
  // The rest may now be held by the runtime, imported by jiti or by a native
  // attempt that failed further on.
  for (const [file, now] of held) {
    if (!outdated.has(file) && !evaluated.has(file)) evaluated.set(file, now)
  }
  return { value: unwrap(mod), deps, digest, loader: 'jiti' }
}

/**
 * The modules jiti has loaded, by path.
 *
 * On Windows it looks for `C:/app/plugin.js` where Node says `C:\app\plugin.js`.
 * What was put in under the one was not found under the other, and jiti went on
 * to the runtime, which had the module from before the edit.
 */
function moduleCache(): ModuleCache {
  if (sep === '/') return {}
  const key = (path: string | symbol): string | symbol =>
    typeof path === 'string' ? path.replaceAll(sep, '/') : path
  return new Proxy<ModuleCache>(
    {},
    {
      get: (modules, path) => Reflect.get(modules, key(path)) as unknown,
      set: (modules, path, value) => Reflect.set(modules, key(path), value)
    }
  )
}

const TYPELESS = 'MODULE_TYPELESS_PACKAGE_JSON'
let quieted = 0
let emitWarning: typeof process.emitWarning | undefined

/**
 * Run a config import without Node's MODULE_TYPELESS_PACKAGE_JSON warning.
 *
 * With no `"type"` in the nearest package.json, as in most Next.js apps and
 * every project migrating from Contentlayer, Node parses the `.ts` config as
 * CommonJS, fails, reparses it as ESM and warns on every build, telling the
 * user to change a field their framework may depend on. The reparse is the
 * only way Node loads that file, so the warning is filtered here, by its code
 * alone and only while a config is imported; every other warning passes
 * through untouched. Counted, so overlapping loads restore the original once.
 */
async function withoutTypelessWarning<T>(load: () => Promise<T>): Promise<T> {
  if (quieted++ === 0) {
    const original = process.emitWarning
    emitWarning = original
    process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
      if (warningCode(warning, rest) === TYPELESS) return
      return (original as (...args: unknown[]) => void).call(process, warning, ...rest)
    } as typeof process.emitWarning
  }
  try {
    return await load()
  } finally {
    if (--quieted === 0 && emitWarning !== undefined) {
      process.emitWarning = emitWarning
      emitWarning = undefined
    }
  }
}

/** The code of a warning, from any of `emitWarning`'s call shapes. */
function warningCode(warning: string | Error, rest: readonly unknown[]): unknown {
  const [second, third] = rest
  if (second && typeof second === 'object') return (second as { code?: unknown }).code
  if (typeof third === 'string') return third
  return (warning as { code?: unknown }).code
}

function unwrap(mod: unknown): unknown {
  if (mod && typeof mod === 'object' && 'default' in mod) {
    return (mod as { default: unknown }).default
  }
  return mod
}

/** What each package manager writes, in the order they are looked for. */
const LOCKFILES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'deno.lock'
]

/** Lockfile path -> digest, read once per process. */
const lockfiles = new Map<string, string>()

/**
 * Digest of the installed dependencies: the nearest lockfile at or above
 * `root`, or '' when there is none.
 *
 * Part of the config digest, which keys `ctx.cache()`. The config's own
 * source and local imports were all it covered, so upgrading a remark plugin
 * or a parser served the results the old version had cached.
 *
 * Nearest, because a monorepo app has no lockfile of its own; every lockfile
 * in that directory, in case two package managers have both left one. Read
 * once per process: the plugins this process runs were loaded from what was
 * installed when it started, and Node keeps them for its lifetime. A dev
 * session that re-read the lockfile after an upgrade would store results of
 * the old code under the new digest, where the next fresh build would find
 * them. Restarting is what loads the new code, and is what changes the digest.
 */
export async function lockfileDigest(root: string): Promise<string> {
  for (let dir = resolve(root); ;) {
    const found: string[] = []
    for (const name of LOCKFILES) {
      const path = join(dir, name)
      let known = lockfiles.get(path)
      if (known === undefined) {
        try {
          known = `${name}:${digestOf(await readFile(path))}`
        } catch {
          continue // absent, or not a file
        }
        lockfiles.set(path, known)
      }
      found.push(known)
    }
    if (found.length > 0) return found.join('\n')
    const parent = dirname(dir)
    if (parent === dir) return ''
    dir = parent
  }
}

async function readOrEmpty(p: string): Promise<string> {
  try {
    return await readFile(p, 'utf8')
  } catch {
    return ''
  }
}

const IMPORT_RE = /(?:^|[\s;])(?:import|export)\b[^'"]*?from\s*['"]([^'"]+)['"]/g
const BARE_IMPORT_RE = /(?:^|[\s;])import\s*['"]([^'"]+)['"]/g
const REQUIRE_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
// `const { S } = await import('./schema.ts')` is an ordinary way to split a
// config up, and it was invisible to the scan: the file was never watched, so
// editing it in dev changed nothing and the config quietly served the old
// schema. Shaped like REQUIRE_RE because the syntax is the same.
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g

const EXTENSIONS = ['', '.ts', '.mts', '.js', '.mjs', '/index.ts', '/index.js']

/** Files worth scanning for imports of their own; a JSON import has none. */
const SCRIPT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/

/** What jiti may leave to the runtime instead of compiling it. */
const PLAIN_JS_RE = /\.[cm]?js$/

/**
 * Collect local imports, transitively, so the watcher knows which
 * files should trigger a config reload. Regex rather than a real parser: this
 * is exactly what Tailwind v4 does, and it avoids an esbuild dependency whose
 * only purpose would be `metafile.inputs`.
 *
 * Transitively, because these files also make up the config digest that keys
 * `ctx.cache()`. Scanning one level deep left a helper imported by the
 * config's own imports out of it, so editing that helper kept every cached
 * result, and the watcher never saw the edit.
 *
 * Every file with what it imports, a file after its imports, so the entry is
 * last.
 */
async function scanDeps(entry: string, source: string): Promise<Map<string, string[]>> {
  const graph = new Map<string, string[]>()
  const seen = new Set<string>([entry])
  const visit = async (file: string, text: string): Promise<void> => {
    const imports = await directDeps(file, text)
    for (const dep of imports) {
      if (seen.has(dep)) continue
      seen.add(dep)
      await visit(dep, SCRIPT_RE.test(dep) ? await readOrEmpty(dep) : '')
    }
    graph.set(file, imports)
  }
  await visit(entry, source)
  return graph
}

/** The local imports of one file, resolved to paths that exist. */
async function directDeps(file: string, source: string): Promise<string[]> {
  const found = new Set<string>()
  const base = dirname(file)
  for (const re of [IMPORT_RE, BARE_IMPORT_RE, REQUIRE_RE, DYNAMIC_IMPORT_RE]) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(source)) !== null) {
      const spec = m[1]
      if (spec) found.add(spec)
    }
  }
  const resolved: string[] = []
  for (const spec of found) {
    if (!/^\.\.?(?:\/|$)/.test(spec)) {
      const path = await resolveNamed(spec, file)
      if (path !== undefined) resolved.push(path)
      continue
    }
    const withoutExt = spec.replace(/\.(ts|mts|js|mjs)$/, '')
    for (const ext of EXTENSIONS) {
      const candidate = resolve(base, withoutExt + ext)
      try {
        const s = await stat(candidate)
        if (s.isFile()) {
          resolved.push(candidate)
          break
        }
      } catch {
        // try the next extension
      }
    }
  }
  return resolved
}

/**
 * The file behind an import that is not a relative path, when it is part of
 * the project: a tsconfig `paths` alias, a `#name` from package.json's
 * `imports`, or a package of the same workspace.
 *
 * Only `./` and `../` were followed, so a schema imported as `@/lib/schema`
 * was never watched, and its edits left every `ctx.cache()` result in place.
 *
 * An installed package gives undefined without loading a resolver: the
 * lockfile digest already covers it.
 */
async function resolveNamed(spec: string, from: string): Promise<string | undefined> {
  // `node:fs`, `npm:zod`, `https://...`, and a Windows or POSIX absolute path.
  if (/^(?:[a-z][\w+.-]*:|\/)/i.test(spec) || isBuiltin(spec)) return undefined
  const name = /^(?:@[^/]+\/)?[^/]+/.exec(spec)?.[0]
  // contentmap itself, linked: its own version is not the config's code.
  if (name === undefined || name === 'contentmap' || name.startsWith('@contentmap/')) {
    return undefined
  }
  if (!spec.startsWith('#') && (await isInstalled(name, dirname(from)))) return undefined

  const { createJiti } = await import('jiti')
  try {
    const url = createJiti(from, { tsconfigPaths: true }).esmResolve(spec, {
      parentURL: pathToFileURL(from).href,
      try: true
    })
    if (url === undefined || !url.startsWith('file:')) return undefined
    const path = fileURLToPath(url)
    return INSTALLED_RE.test(path) || !(await stat(path)).isFile() ? undefined : path
  } catch {
    // Not something this can follow. If it is a mistake in the config, loading
    // the config says so, and better.
    return undefined
  }
}

const INSTALLED_RE = /[\\/]node_modules[\\/]/

/** `name` is in a `node_modules` at or above `dir`, and not a link out of it. */
async function isInstalled(name: string, dir: string): Promise<boolean> {
  for (;;) {
    try {
      return INSTALLED_RE.test(await realpath(join(dir, 'node_modules', name)))
    } catch {
      const parent = dirname(dir)
      if (parent === dir) return false
      dir = parent
    }
  }
}
