import { realpath, stat } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type {
  AfterBuildHook,
  BuilderOptions,
  CollectionDefinition,
  EmitFormat,
  OutputOptions,
  Parser,
  ResolvedConfig,
  ResolvedOutput,
  SecretPatternPolicy,
  Severity,
  UserConfig,
  ResolvedCollection
} from '../types.ts'
import { DEFAULT_ASSET_EXTENSIONS } from '../assets/index.ts'
import { parserNames } from '../parsers/index.ts'
import { isIdentifier, isWithin, suggest } from '../utils/paths.ts'
import { cacheKey } from '../utils/digest.ts'
import { lockfileDigest, loadModule } from './load.ts'
import { pascalSingular } from './type-name.ts'

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
  readonly hint: string | undefined
  /** Config file this concerns, when known. Never guessed from a stack trace. */
  readonly file: string | undefined
  constructor(message: string, hint?: string, file?: string) {
    super(message)
    this.hint = hint
    this.file = file
  }
}

export const CONFIG_NAMES: readonly string[] = [
  'contentmap.config.ts',
  'contentmap.config.mts',
  'contentmap.config.js',
  'contentmap.config.mjs'
]

/**
 * Find the config in the project root only.
 *
 * Deliberately does NOT walk up parent directories: velite recurses three
 * levels and can silently pick up a monorepo parent's config, which produces
 * baffling output in a workspace.
 */
export async function findConfig(root: string): Promise<string> {
  for (const name of CONFIG_NAMES) {
    const candidate = resolve(root, name)
    try {
      const s = await stat(candidate)
      if (s.isFile()) return candidate
    } catch {
      // next candidate
    }
  }
  throw new ConfigError(
    `No contentmap config found in ${root}`,
    `Create one of: ${CONFIG_NAMES.join(', ')} — or pass --config <path>.`
  )
}

const DEFAULT_HEAVY = ['content', 'html', 'mdx', 'body', 'raw'] as const

export async function resolveConfig(options: BuilderOptions = {}): Promise<ResolvedConfig> {
  const cwd = options.root ? resolve(options.root) : process.cwd()
  const configPath = options.config
    ? isAbsolute(options.config)
      ? options.config
      : resolve(cwd, options.config)
    : await findConfig(cwd)

  const loaded = await loadModule(configPath)
  const user = loaded.value as UserConfig | undefined

  if (!user || typeof user !== 'object') {
    throw new ConfigError(
      'Config has no default export',
      'Export your config as default: `export default defineConfig({ ... })`',
      configPath
    )
  }
  if (!user.collections || typeof user.collections !== 'object') {
    throw new ConfigError(
      'Config does not define any collections',
      'Add a `collections` object: `defineConfig({ collections: { posts } })`',
      configPath
    )
  }

  const base = user.root ? resolve(dirname(configPath), user.root) : dirname(configPath)
  const out = user.output ?? {}
  warnUnknown(user, CONFIG_OPTIONS, 'The config')
  warnUnknown(out, OUTPUT_OPTIONS, '`output`')
  const dir = resolve(base, options.outDir ?? out.dir ?? '.contentmap')
  const output: ResolvedOutput = {
    dir,
    cacheDir: resolve(base, options.cacheDir ?? out.cacheDir ?? join(dir, '.cache')),
    assets: resolve(base, out.assets ?? 'public/_content'),
    assetsBase: out.assetsBase ?? '/_content/',
    assetsName: out.assetsName ?? '[name]-[hash:8].[ext]',
    format: formatOf(
      options.format === undefined ? 'output.format' : 'format',
      options.format ?? out.format ?? 'modules',
      configPath
    ),
    types:
      out.types === false
        ? false
        : oneOf('output.types', out.types ?? 'trampoline', TYPES, configPath),
    jsonSchema: out.jsonSchema ?? true,
    clean: options.clean ?? out.clean ?? false
  }

  if (output.cacheDir === output.dir) {
    // Otherwise `clean` has no honest move: removing the directory destroys
    // the cache, and keeping it makes --clean a silent no-op. Failing here is
    // the only outcome that cannot surprise anyone later.
    throw new ConfigError(
      'output.cacheDir must not be the output directory itself',
      'Point it at a subdirectory such as `.contentmap/.cache` (the default), or somewhere outside the output entirely.',
      configPath
    )
  }

  if (out.types === 'explicit') {
    throw new ConfigError(
      "output.types: 'explicit' is not implemented yet",
      "Use 'trampoline' (the default) or false. Explicit structural .d.ts emission is planned: https://github.com/satvikmaker/contentmap/blob/main/ROADMAP.md"
    )
  }

  const collections = validateCollections(user.collections, base, user.parsers ?? [])
  await refuseOutputOver(output.dir, base, configPath, collections)
  const concurrency = countOption(
    'concurrency',
    options.concurrency ?? user.concurrency ?? availableParallelism(),
    configPath
  )
  const readConcurrency = countOption('readConcurrency', user.readConcurrency ?? 64, configPath)

  return {
    dryRun: options.dryRun ?? false,
    frozen: options.frozen ?? false,
    drafts: draftsOption(options.drafts, configPath),
    root: base,
    configPath,
    configDeps: loaded.deps,
    // The installed packages too: a plugin's output is part of the cache.
    configDigest: cacheKey(loaded.digest, await lockfileDigest(base)),
    collections,
    output,
    parsers: user.parsers ?? [],
    renderer: user.renderer,
    images: user.images,
    mdx: user.mdx,
    assetExtensions: (user.assetExtensions ?? DEFAULT_ASSET_EXTENSIONS).map(e =>
      e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`
    ),
    concurrency,
    readConcurrency,
    onValidationError: oneOf(
      options.onValidationError === undefined ? 'onValidationError' : 'onValidationError option',
      options.onValidationError ?? user.onValidationError ?? 'fail',
      SEVERITIES,
      configPath
    ),
    onUnknownField: oneOf('onUnknownField', user.onUnknownField ?? 'warn', SEVERITIES, configPath),
    onSecretPattern: oneOf(
      'onSecretPattern',
      user.onSecretPattern ?? 'warn',
      SECRET_PATTERN_POLICIES,
      configPath
    ),
    afterBuild: afterBuildHooks(user.afterBuild, configPath)
  }
}

export const SEVERITIES: readonly Severity[] = ['fail', 'warn', 'skip', 'ignore']
export const FORMATS: readonly EmitFormat[] = ['modules', 'bundle']
const SECRET_PATTERN_POLICIES: readonly SecretPatternPolicy[] = ['fail', 'warn', 'ignore']
const TYPES = ['trampoline', 'explicit'] as const

// Typed by the interfaces, so an option added there and not here does not
// compile.
const CONFIG_OPTIONS: Record<keyof UserConfig, true> = {
  collections: true,
  root: true,
  output: true,
  parsers: true,
  renderer: true,
  images: true,
  mdx: true,
  assetExtensions: true,
  concurrency: true,
  readConcurrency: true,
  onValidationError: true,
  onUnknownField: true,
  onSecretPattern: true,
  afterBuild: true
}
const OUTPUT_OPTIONS: Record<keyof OutputOptions, true> = {
  dir: true,
  cacheDir: true,
  assets: true,
  assetsBase: true,
  assetsName: true,
  format: true,
  types: true,
  jsonSchema: true,
  clean: true
}
const COLLECTION_OPTIONS: Record<keyof CollectionDefinition, true> = {
  name: true,
  loader: true,
  directory: true,
  include: true,
  exclude: true,
  parser: true,
  schema: true,
  single: true,
  typeName: true,
  index: true,
  heavy: true,
  transform: true,
  sort: true,
  draft: true,
  format: true
}

/**
 * Say so when an option does not exist.
 *
 * The types refuse one, but nothing checks types in a `.js` config, and
 * loading a `.ts` one only strips them: `onValidationErrors: 'warn'` had no
 * effect and no message. A warning, not an error, since a config with a key
 * of its own has always built.
 */
function warnUnknown(given: object, known: Record<string, true>, where: string): void {
  for (const option of Object.keys(given)) {
    if (Object.hasOwn(known, option)) continue
    const guess = suggest(option, Object.keys(known))
    process.emitWarning(
      `${where} has an option contentmap does not know, "${option}", which is ignored.${guess ? ` Did you mean "${guess}"?` : ''}`,
      { type: 'ContentmapWarning', code: 'CM_UNKNOWN_OPTION' }
    )
  }
}

/**
 * Why `value` is not one of `allowed`, or undefined when it is.
 *
 * Shared with the CLI so a flag and a config key are refused in the same
 * words. Unchecked, a typo fell through every comparison: a policy of `wran`
 * matched neither `fail` nor `warn` and behaved like `skip`, dropping every
 * invalid document without a word.
 */
export function notOneOf(
  label: string,
  value: unknown,
  allowed: readonly string[]
): { message: string; hint: string } | undefined {
  if (typeof value === 'string' && allowed.includes(value)) return undefined
  const guess = typeof value === 'string' ? suggest(value, allowed) : undefined
  return {
    message: `${label} must be one of ${allowed.map(a => `"${a}"`).join(', ')}, got ${JSON.stringify(value) ?? String(value)}`,
    hint: guess ? `Did you mean "${guess}"?` : `Use one of: ${allowed.join(', ')}.`
  }
}

/**
 * `notOneOf` for an emit format. `both` is accepted while it is deprecated,
 * and left out of the did-you-mean list so nobody is pointed at it.
 */
export function notAFormat(
  label: string,
  value: unknown
): { message: string; hint: string } | undefined {
  if (value === 'both') return undefined
  return notOneOf(label, value, FORMATS)
}

/**
 * Validate an emit format, and turn the deprecated `both` into `modules`.
 *
 * `both` wrote exactly what `modules` writes, and nothing documented what else
 * it was meant to do. 1.x deprecates before it removes, so a config that sets
 * it keeps building, byte for byte the same, and is told what to write.
 */
function formatOf(label: string, value: unknown, configPath?: string): EmitFormat {
  const problem = notAFormat(label, value)
  if (problem) throw new ConfigError(problem.message, problem.hint, configPath)
  if (value === 'both') {
    process.emitWarning(
      `${label} "both" is deprecated and will be removed in 2.0. It writes exactly what "modules" writes: use "modules", the default, and the output stays the same.`,
      { type: 'DeprecationWarning', code: 'CM_FORMAT_BOTH' }
    )
    return 'modules'
  }
  return value as EmitFormat
}

function oneOf<T extends string>(
  label: string,
  value: unknown,
  allowed: readonly T[],
  configPath?: string
): T {
  const problem = notOneOf(label, value, allowed)
  if (problem) throw new ConfigError(problem.message, problem.hint, configPath)
  return value as T
}

/**
 * The output directory must hold nothing but output.
 *
 * `clean` removes it, and every build writes `index.js` and `package.json`
 * into it. Pointed at the project root or a content directory — one typo in
 * `output.dir` — `--clean` deleted the content and the config with it.
 *
 * Compared as written and, when the output directory exists, as the
 * filesystem resolves both paths. On macOS and Windows `Content` and
 * `content` are one directory, and a symlink can make two spellings one: the
 * paths alone said "different", and `--clean` deleted the content.
 */
async function refuseOutputOver(
  dir: string,
  root: string,
  configPath: string,
  collections: Record<string, ResolvedCollection>
): Promise<void> {
  const guarded: [string, string][] = [
    ['the project root', root],
    ['the config file', configPath]
  ]
  for (const collection of Object.values(collections)) {
    if (collection.directory) {
      guarded.push([`the directory of collection "${collection.name}"`, collection.directory])
    }
  }
  const real = await onDisk(dir)
  for (const [what, path] of guarded) {
    let contains = isWithin(dir, path)
    let target: string | undefined
    if (!contains && real !== undefined) {
      target = await onDisk(path)
      contains = target !== undefined && isWithin(real, target)
    }
    if (!contains) continue
    throw new ConfigError(
      `output.dir (${dir}) contains ${what}${target === undefined ? '' : ` (on disk, ${target})`}`,
      'The output directory is removed by `clean` and overwritten by every build. Point it at a directory of its own, such as `.contentmap` (the default).',
      configPath
    )
  }
}

/**
 * The path as the filesystem spells it, or undefined when it does not exist.
 * `fs/promises` realpath is the native one, which also canonicalises case.
 */
async function onDisk(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch {
    return undefined
  }
}

/**
 * A parallelism limit that is actually a number.
 *
 * `Number(process.env.UNSET)` is NaN, and NaN passed every check downstream:
 * `concurrency` built 0 documents and exited 0, `readConcurrency` crashed
 * inside the reader. Naming the option here is the only place that can.
 */
function countOption(name: string, value: unknown, configPath: string): number {
  if (typeof value === 'number' && !Number.isNaN(value)) return value
  throw new ConfigError(
    `\`${name}\` must be a number, got ${typeof value === 'number' ? 'NaN' : (JSON.stringify(value) ?? typeof value)}`,
    'A value read from an environment variable that is not set becomes NaN. Give it a default, or leave the option out.',
    configPath
  )
}

/**
 * Whether drafts are included, refusing anything but a boolean.
 *
 * `drafts: process.env.PREVIEW` is the string "false" when the variable is set
 * to false, which is truthy: it would publish every draft.
 */
function draftsOption(value: unknown, configPath: string): boolean {
  if (value === undefined) return false
  if (typeof value === 'boolean') return value
  throw new ConfigError(
    `\`drafts\` must be true or false, got ${JSON.stringify(value) ?? typeof value}`,
    "An environment variable is always a string. Compare it: `drafts: process.env.PREVIEW === 'true'`.",
    configPath
  )
}

/** One hook or several, as a list; anything else is a mistake worth naming now. */
function afterBuildHooks(
  value: UserConfig['afterBuild'],
  configPath: string
): readonly AfterBuildHook[] {
  if (value === undefined) return []
  const hooks: unknown[] = Array.isArray(value) ? [...(value as unknown[])] : [value]
  if (hooks.some(hook => typeof hook !== 'function')) {
    throw new ConfigError(
      '`afterBuild` must be a function, or an array of functions',
      'Each is called with `{ documents, writeFile, root, collections, logger }` once a build succeeds.',
      configPath
    )
  }
  return hooks as AfterBuildHook[]
}

/**
 * The name each definition object was registered under.
 *
 * `name` has been optional since 0.2 — it defaults to the key in
 * `collections` — so the object a user passes back to `ctx.documents(posts)`
 * may carry no name at all. Looking it up by its own `name` failed with
 * "unknown collection" for a collection that plainly exists. Keyed by the
 * object the user wrote, because that is what they hand back.
 */
const registered = new WeakMap<object, string>()

/** The collection a reference names: a name, a definition, or `{ name }`. */
export function collectionNameOf(ref: unknown): string | undefined {
  if (typeof ref === 'string') return ref
  if (ref === null || typeof ref !== 'object') return undefined
  const own = (ref as { name?: unknown }).name
  return registered.get(ref) ?? (typeof own === 'string' ? own : undefined)
}

/**
 * Reject configs that would emit broken output.
 *
 * content-collections derives export names via `pluralize` with no collision
 * check, so collections named `post` and `posts` both emit `allPosts` — a
 * duplicate import and a SyntaxError — while the build reports success. Here
 * that is a config error before anything is written.
 */
function validateCollections(
  input: Record<string, CollectionDefinition>,
  base: string,
  parsers: readonly Parser[]
): Record<string, ResolvedCollection> {
  const out: Record<string, ResolvedCollection> = {}
  const typeNames = new Map<string, string>()
  const names = new Map<string, string>()

  for (const [key, def] of Object.entries(input)) {
    if (!def || typeof def !== 'object') {
      throw new ConfigError(`Collection "${key}" is not a collection definition`)
    }
    const name = def.name ?? key
    warnUnknown(def, COLLECTION_OPTIONS, `Collection "${name}"`)
    if (!isIdentifier(name)) {
      throw new ConfigError(
        `Collection name "${name}" is not a valid JavaScript identifier`,
        'Collection names become export names, so they must match /^[A-Za-z_$][A-Za-z0-9_$]*$/.'
      )
    }
    if (RESERVED.has(name)) {
      throw new ConfigError(
        `Collection name "${name}" is reserved`,
        'It becomes an export name in the generated module, which would not parse.'
      )
    }
    const duplicate = names.get(name)
    if (duplicate !== undefined) {
      throw new ConfigError(
        `Two collections are both named "${name}" (config keys "${duplicate}" and "${key}")`,
        'Collection names become export names, so they must be unique.'
      )
    }
    names.set(name, key)
    if (def.loader) {
      if (def.directory ?? def.include) {
        throw new ConfigError(
          `Collection "${name}" sets both \`loader\` and \`directory\`/\`include\``,
          'A collection has one source. Remove the file options, or remove the loader.'
        )
      }
    } else {
      if (!def.directory) {
        throw new ConfigError(
          `Collection "${name}" is missing \`directory\``,
          'File-based collections need `directory` and `include`; other sources need a `loader`.'
        )
      }
      if (!def.include) {
        throw new ConfigError(`Collection "${name}" is missing \`include\``)
      }
    }
    if (typeof def.parser === 'string' && !parserNames(parsers).includes(def.parser)) {
      const guess = suggest(def.parser, parserNames(parsers))
      throw new ConfigError(
        `Collection "${name}" uses an unknown parser "${def.parser}"`,
        guess
          ? `Did you mean "${guess}"?`
          : `Use one of: ${parserNames(parsers).join(', ')}. Your own go in the config's \`parsers\`.`
      )
    }
    const draft: unknown = def.draft
    if (draft !== undefined && typeof draft !== 'function') {
      throw new ConfigError(
        `Collection "${name}" has a \`draft\` that is not a function`,
        'It says whether one document is a draft. For a boolean field named `draft`: `draft: doc => doc.draft`.'
      )
    }
    // arktype's Type is CALLABLE, so a `typeof === "object"` check rejects a
    // perfectly valid Standard Schema implementation. Test for the interface,
    // not for a representation.
    if (!isStandardSchema(def.schema)) {
      throw new ConfigError(
        `Collection "${name}" has no Standard Schema in \`schema\``,
        'Pass a zod, valibot, arktype or effect schema — anything implementing Standard Schema.'
      )
    }

    const format =
      def.format === undefined ? undefined : formatOf(`Collection "${name}" format`, def.format)

    const typeName = def.typeName ?? pascalSingular(name)
    const clash = typeNames.get(typeName)
    if (clash !== undefined) {
      throw new ConfigError(
        `Collections "${clash}" and "${name}" both produce the type name "${typeName}"`,
        `Set an explicit \`typeName\` on one of them.`
      )
    }
    typeNames.set(typeName, name)

    const heavy = def.heavy ?? DEFAULT_HEAVY
    if (def.index) {
      const conflict = def.index.filter(f => heavy.includes(f))
      if (conflict.length > 0) {
        throw new ConfigError(
          `Collection "${name}" lists ${conflict.map(c => `"${c}"`).join(', ')} in both \`index\` and \`heavy\``,
          'A heavy field is never carried in the index, so listing it there has no effect.'
        )
      }
    }

    registered.set(def, name)
    out[name] = {
      ...def,
      name,
      key,
      typeName,
      ...(def.directory === undefined ? {} : { directory: resolve(base, def.directory) }),
      ...(format === undefined ? {} : { format }),
      heavy
    }
  }

  if (Object.keys(out).length === 0) {
    throw new ConfigError('No collections defined', 'Add at least one collection.')
  }
  return out
}

/**
 * A Standard Schema is anything carrying a `~standard` property with a
 * `validate` function — object or function, since vendors differ.
 */
function isStandardSchema(value: unknown): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false
  const standard = (value as { '~standard'?: { validate?: unknown } })['~standard']
  return typeof standard?.validate === 'function'
}

/**
 * Words that are valid identifiers by regex but cannot be used as export
 * names, or would shadow something in the generated module.
 */
const RESERVED = new Set(
  // Every reserved word of a module, which is strict code: `package` and
  // `interface` are as unusable there as `case`. A name missing from this list
  // built a module that no bundler could parse, and reported success.
  (
    'arguments await break case catch class const continue debugger default delete do else enum ' +
    'eval export extends false finally for function if implements import in instanceof interface ' +
    'let new null package private protected public return static super switch this throw true try ' +
    'typeof undefined var void while with yield ' +
    // What the generated module imports from contentmap/runtime.
    'collection'
  ).split(' ')
)
