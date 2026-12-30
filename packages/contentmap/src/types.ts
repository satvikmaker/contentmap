import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Loader } from './loaders/types.ts'

type InferOutput<T extends StandardSchemaV1> = StandardSchemaV1.InferOutput<T>

export type Promisable<T> = T | Promise<T>

/** How a class of problem affects the build. */
export type Severity = 'fail' | 'warn' | 'skip' | 'ignore'

/** See `UserConfig.onSecretPattern`. */
export type SecretPatternPolicy = 'fail' | 'warn' | 'ignore'

export type DiagnosticSeverity = 'error' | 'warning' | 'info'

export interface Diagnostic {
  code: string
  severity: DiagnosticSeverity
  message: string
  file?: string
  line?: number
  column?: number
  /** Dot-path into the document, e.g. `nested.deep` or `list[0].a`. */
  field?: string
  /** Actionable next step or did-you-mean. */
  hint?: string
  /** Rendered source excerpt with a caret. Human output only; never in --json. */
  frame?: string
  collection?: string
  documentId?: string
}

/** Identity and provenance of one document. */
export interface DocumentMeta {
  id: string
  filePath: string
  fileName: string
  directory: string
  extension: string
  /** URL-ish path: extension stripped, trailing `/index` removed. */
  path: string
  slug: string
  digest: string
}

export interface ParsedFile {
  data: Record<string, unknown>
  body?: string
}

export interface RenderInput {
  /** Document body, frontmatter already stripped. */
  body: string
  /** Absolute path, for renderers that resolve relative references. */
  path: string
  meta: DocumentMeta
}

export interface Heading {
  depth: number
  text: string
  id: string
}

/**
 * A markdown renderer.
 *
 * Core ships none. The measured spread between engines is 0.57ms and 58.8ms for
 * the same document, so hard-wiring one is the mistake velite made — it inlines
 * the whole unified graph at build time, leaving users unable to dedupe or
 * patch remark, and security scanners with nothing to see.
 *
 * `toPlain` and `headings` are optional: core derives both from the rendered
 * HTML when a renderer does not provide them, so a minimal renderer is a single
 * function.
 */
export interface Renderer {
  name: string
  toHtml(input: RenderInput, options?: unknown): Promisable<string>
  toPlain?(input: RenderInput): Promisable<string>
  headings?(input: RenderInput): Promisable<readonly Heading[]>
}

export interface ImageMeasurement {
  width: number
  height: number
  format: string
}

export interface ImagePlaceholder {
  /** Data URI, generated at build time so the client ships no decoder. */
  dataUri: string
  /** Average colour as #rrggbb. */
  color: string
  opaque: boolean
}

/**
 * Measures images and optionally produces a placeholder.
 *
 * Split from the renderer because the two have nothing to do with each other,
 * and split out of core because measuring costs a dependency most projects that
 * only ship prose do not need.
 */
/**
 * Compiles MDX to JavaScript.
 *
 * Separate from `Renderer` because MDX does not produce HTML. It produces a
 * component, which only exists once a JSX runtime has evaluated it — so what a
 * build can emit is the code, not the result. Kept out of core: @mdx-js/mdx
 * brings a unified stack that a project rendering plain markdown should never
 * pay for.
 */
export interface MdxCompiler {
  name: string
  /** JavaScript function body, per @mdx-js/mdx `outputFormat: 'function-body'`. */
  compile(input: RenderInput, options?: unknown, host?: MdxHost): Promisable<string>
  /**
   * What the document shows, as HTML, for `ctx.plain()`, `ctx.excerpt()`,
   * `ctx.toc()` and `ctx.readingTime()` to read. Without it, or for a document
   * it returns undefined for, they read what the `renderer` makes of the
   * source.
   */
  toHtml?(input: RenderInput): Promisable<string | undefined>
}

/** What a build does for a document while its MDX is compiled. */
export interface MdxHost {
  /** Compile the document again when this file changes: a component it bundles. */
  addWatchFile(path: string): void
  /**
   * Copy the file a relative URL refers to, and return where the page finds
   * it. Undefined for a URL that is not a relative reference to an asset.
   */
  resolveAsset(url: string): Promise<{ src: string; width?: number; height?: number } | undefined>
}

export interface ImageProcessor {
  name: string
  measure(buffer: Uint8Array, path: string): Promisable<ImageMeasurement | undefined>
  placeholder?(buffer: Uint8Array, path: string): Promisable<ImagePlaceholder | undefined>
}

export interface Asset {
  /** Public URL. */
  src: string
  /** Bytes on disk. */
  size: number
}

export interface Image extends Asset {
  width: number
  height: number
  format: string
  aspectRatio: number
  /** Absent when no decoder is available (e.g. installed with --omit=optional). */
  placeholder?: string
  color?: string
}

export interface MarkdownRenderOptions {
  /**
   * Rewrite relative asset URLs in the output and copy what they point at.
   * Default true.
   */
  assets?: boolean
  /** Passed through to the renderer. */
  renderer?: unknown
}

export interface TocEntry {
  depth: number
  text: string
  id: string
  children: TocEntry[]
}

export interface ReadingTime {
  minutes: number
  words: number
  characters: number
}

export interface ExcerptOptions {
  /** Maximum characters. Default 260. */
  length?: number
  /** Explicit cut marker in the source. Default `<!--more-->`. */
  separator?: string | false
}

export interface TocOptions {
  /** Shallowest heading level included. Default 2. */
  minDepth?: number
  /** Deepest heading level included. Default 3. */
  maxDepth?: number
}

export interface ReadingTimeOptions {
  /** Words per minute. Default 265, the constant Gatsby popularised. */
  wpm?: number
}

/** Signals that a document should be dropped without being an error. */
export const SKIP: unique symbol = Symbol.for('contentmap.skip')
export interface SkipSignal {
  readonly [SKIP]: true
  readonly reason: string | undefined
}

/**
 * What a `transform` receives alongside the validated document.
 *
 * Derived values live here rather than in the schema because the schema belongs
 * to the user's validator. Velite put them in the schema and had to fork Zod to
 * do it — 5,754 lines and three years of unfixable type-leak bugs.
 */
export interface TransformContext {
  meta: DocumentMeta
  /**
   * Absolute path of the file this document was read from.
   *
   * `meta.filePath` is relative to the collection's directory, so a transform
   * that wants to `stat` its own source, read a sibling, or ask git about it
   * had to rebuild the path from the configured directory and hope the process
   * was running in the project root. It is deliberately not on `meta`: that is
   * serialized into every emitted document, and an absolute path would put
   * this machine's directory layout into generated output and make two
   * checkouts disagree.
   *
   * `undefined` for a document that never came from a file — anything a
   * `defineLoader` source or `http()` produced.
   */
  sourcePath: string | undefined
  /** Raw body, frontmatter stripped. */
  body: string
  /** Rendered HTML, via the configured renderer. Memoised per document. */
  markdown(options?: MarkdownRenderOptions): Promise<string>
  /**
   * MDX compiled to a JavaScript function body. Memoised per document.
   *
   * A string, because that is what a build can put in a data module. Evaluate
   * it with `run()` from `@mdx-js/mdx` and your framework's JSX runtime.
   */
  mdx(options?: unknown): Promise<string>
  /** Copy a file referenced relative to this document; returns its public URL. */
  asset(path: string): Promise<string>
  /** Copy an image and measure it. */
  image(path: string): Promise<Image>
  /** Body as plain text, markup removed. Memoised. */
  plain(): Promise<string>
  excerpt(options?: ExcerptOptions): Promise<string>
  toc(options?: TocOptions): Promise<TocEntry[]>
  readingTime(options?: ReadingTimeOptions): Promise<ReadingTime>
  /** Drop this document. Reported, not an error. */
  skip(reason?: string): never

  // — relations —
  /**
   * Every document in another collection, fully transformed.
   *
   * Always transformed. content-collections mutates its collection array inside
   * a sequential loop, so this returns transformed documents when the target
   * appears earlier in the config and untransformed ones when it appears later:
   * reordering an array silently changes your data (their issue #396, open
   * since Nov 2024). Here the target is built on demand, so order is irrelevant.
   */
  documents<C extends CollectionRef>(collection: C): Promise<DocumentOf<C>[]>
  /**
   * Every OTHER document in this collection, as validated by the schema.
   *
   * Pre-transform by construction: a transform cannot see its own collection's
   * transformed output without the collection depending on itself. This is what
   * "related posts" and "previous/next" need, and asking for the collection
   * itself through `documents()` is reported as a cycle.
   */
  siblings<T = AnyDocument>(): Promise<T[]>
  /**
   * Embed one document. Missing ids fail the build, naming the file.
   *
   * From another collection the document is fully transformed, as
   * `documents()` returns it. From this document's own collection (a page
   * naming its parent page) it is the schema-validated, pre-transform form
   * that `siblings()` returns, for the same reason: the transformed form would
   * make the collection depend on itself.
   */
  resolve<C extends CollectionRef>(collection: C, id: string): Promise<DocumentOf<C>>
  /**
   * Embed several. Every missing id is reported, not just the first. From
   * this document's own collection they are pre-transform, as in `resolve()`.
   */
  resolveMany<C extends CollectionRef>(
    collection: C,
    ids: readonly string[]
  ): Promise<DocumentOf<C>[]>
  /** Check an id exists and return it, without embedding the document. */
  reference(collection: CollectionRef, id: string): Promise<string>

  // — expensive work —
  /**
   * Run `fn` once and reuse the result until `input` or the config changes.
   *
   * Values round-trip through a structured codec, so a cached `Date` is still a
   * `Date` on a warm build.
   */
  cache<T>(input: unknown, fn: () => Promise<T> | T, options?: { key?: string }): Promise<T>

  // — escape hatches —
  /**
   * Write a file to `<output.dir>/files/<name>`. Returns its path relative to
   * the project root, with forward slashes on every system.
   */
  emitFile(name: string, content: string | Uint8Array): Promise<string>
  /** Mark a file as a rebuild trigger for this document. */
  addWatchFile(path: string): void

  logger: Logger
}

/**
 * A collection, referred to by its definition or its name.
 *
 * Structural on purpose: every definition has a schema. This was
 * `CollectionDefinition<never, never>`, which a definition with a transform
 * is not assignable to — its transform returns something, and nothing is
 * assignable to `never` — so `ctx.resolve(authors, id)` failed to type-check
 * for any collection that had a transform. Only a real `next build` noticed.
 */
export type CollectionRef = { readonly schema: StandardSchemaV1 } | { name: string } | string

/**
 * The document type a collection produces.
 *
 * Passing the definition itself — `ctx.resolve(authors, id)` — recovers the
 * author's real shape, including whatever its transform added. Referring to a
 * collection by name cannot be typed, so it degrades to `AnyDocument`.
 */
export type DocumentOf<C> =
  C extends CollectionDefinition<infer S, infer O>
    ? (unknown extends O ? InferOutput<S> : O) extends infer Data
      ? Data extends Record<string, unknown>
        ? Data & { _meta: Omit<DocumentMeta, 'digest'> }
        : AnyDocument
      : AnyDocument
    : AnyDocument

export interface Logger {
  info(message: string): void
  warn(message: string): void
  debug(message: string): void
}

export interface Parser {
  name: string
  extensions: readonly string[]
  hasBody: boolean
  parse(input: { content: string; path: string }): Promisable<ParsedFile | ParsedFile[]>
}

export interface CollectionDefinition<
  TSchema extends StandardSchemaV1 = StandardSchemaV1,
  TOut = unknown
> {
  /**
   * Defaults to the key in `collections`.
   *
   * Required by the type until 0.2, while the resolver had always defaulted it
   * — so the docs omitted it, the compiler demanded it, and every config
   * repeated a name it had already written one line above.
   */
  name?: string
  /**
   * Where the documents come from.
   *
   * Supply a `loader` for anything that is not local files. `directory` and
   * `include` are then unused.
   */
  loader?: Loader
  directory?: string
  include?: string | readonly string[]
  exclude?: string | readonly string[]
  parser?: string | Parser
  schema: TSchema
  single?: boolean
  typeName?: string
  /** Fields carried in the eager index. Defaults to all non-heavy fields. */
  index?: readonly string[]
  /** Fields never carried in the index. Defaults to content/html/mdx/body/raw. */
  heavy?: readonly string[]
  /**
   * Derive fields the schema cannot: rendered HTML, reading time, excerpts.
   * The return value becomes the document type.
   */
  /**
   * Method syntax, deliberately.
   *
   * As a property with a function type this parameter is contravariant under
   * `strictFunctionTypes`, so a concrete collection stops being assignable to
   * the erased `CollectionDefinition` that `UserConfig.collections` holds —
   * and every user with a transform gets a type error inside their own config
   * file. `next build` type-checks the project, so it failed the build
   * outright. Method syntax is bivariant, which is what the container needs;
   * `defineCollection` still infers `doc` from the schema at the call site,
   * so nothing is lost where the type actually matters.
   */
  transform?(doc: InferOutput<TSchema>, ctx: TransformContext): TOut | Promise<TOut>
  /**
   * Applied after the default id sort, before emission.
   *
   * content-collections refuses to provide this (issue #169, closed as
   * documentation), so every consumer re-sorts at runtime. Sorting once at
   * build time is free and removes universal boilerplate.
   */
  sort?: (a: AnyDocument, b: AnyDocument) => number
  /**
   * Which documents are drafts: `draft: post => post.draft`.
   *
   * `contentmap dev` and a framework's dev server include them. `contentmap
   * build`, `contentmap check` and production builds leave them out, unless
   * run with `--drafts` or the `drafts` option, for a preview deployment.
   *
   * A draft left out is out of everything: it is never transformed, its
   * images are not copied, and `ctx.documents()`, `ctx.siblings()` and
   * `afterBuild` hooks do not see it. Nor does it fail the build when it does
   * not match the schema yet.
   *
   * Called with each document as the schema validated it, plus `_meta`, so a
   * folder or a file name can decide as well as a field. Nothing, as an
   * optional field left unset gives, means no. Method syntax for the reason
   * given on `transform`.
   */
  draft?(
    doc: InferOutput<TSchema> & { _meta: Omit<DocumentMeta, 'digest'> }
  ): boolean | null | undefined
  format?: EmitFormat
}

/**
 * A document as a `sort` comparator, a transform's `ctx.resolve()` and an
 * `afterBuild` hook see it: schema output plus `_meta`. The build-internal
 * `digest` is stripped before documents are handed over, so it is not offered.
 */
export type AnyDocument = Record<string, unknown> & { _meta: Omit<DocumentMeta, 'digest'> }

/**
 * Compile-time rejection carrying a human-readable sentence.
 *
 * Embedding the explanation in the type means `tsc` prints actual guidance and
 * a docs link, instead of a structural mismatch the reader has to decode. The
 * technique is content-collections'; it is the one piece of their type layer
 * worth copying wholesale.
 */
export declare const invalid: unique symbol
export interface InvalidType<Message extends string, T> {
  readonly [invalid]: Message
  readonly received: T
}

export type NotSerializable =
  'Documents are written to disk as JavaScript, so every field must be serializable. Functions and symbols cannot be emitted — return plain data from `transform`.'

/**
 * True when `T` contains a function or symbol anywhere.
 *
 * Deliberately shallow in what it special-cases: Date/RegExp/URL/Map/Set all
 * round-trip through our serializer, so only the genuinely unemittable types
 * are rejected. Recursion is bounded by `Depth` to keep tsc cheap.
 */
type IsAny<T> = 0 extends 1 & T ? true : false

export type HasUnserializable<T, Depth extends readonly unknown[] = []> = Depth['length'] extends 6
  ? false
  : // `any` satisfies BOTH branches of every conditional, so it resolves to
    // `boolean` and `true extends boolean` reports a false positive — a schema
    // using z.any() would be rejected as unemittable.
    IsAny<T> extends true
    ? false
    : T extends (...args: never[]) => unknown
      ? true
      : T extends symbol
        ? true
        : T extends Date | RegExp | URL | string | number | boolean | bigint | null | undefined
          ? false
          : T extends readonly (infer U)[]
            ? HasUnserializable<U, [...Depth, 0]>
            : T extends Map<infer K, infer V>
              ? HasUnserializable<K | V, [...Depth, 0]>
              : T extends Set<infer U>
                ? HasUnserializable<U, [...Depth, 0]>
                : T extends object
                  ? true extends {
                      [K in keyof T]-?: HasUnserializable<T[K], [...Depth, 0]>
                    }[keyof T]
                    ? true
                    : false
                  : false

/**
 * `modules` writes one module per document behind a lazy index; `bundle`
 * inlines every document in the index.
 *
 * `both` is deprecated and will be removed in 2.0: it writes exactly what
 * `modules` writes. Setting it builds as `modules` and prints a
 * DeprecationWarning.
 */
export type EmitFormat = 'modules' | 'bundle' | 'both'

export interface OutputOptions {
  dir?: string
  /** Incremental cache location. Defaults to `<dir>/.cache`. */
  cacheDir?: string
  assets?: string
  assetsBase?: string
  assetsName?: string
  format?: EmitFormat
  types?: 'trampoline' | 'explicit' | false
  /**
   * Write a JSON Schema for each collection to `<dir>/json-schema/<name>.json`,
   * for editors to complete and check data files with. Default true. Needs a
   * validator that can describe itself: zod 4.2 and arktype 2.1.28 can.
   */
  jsonSchema?: boolean
  clean?: boolean
}

/**
 * A collection after resolution, with every default filled in.
 *
 * `name` is optional on the way in and guaranteed on the way out, so the
 * builder never has to re-derive it and a user never has to repeat the key
 * they just wrote.
 *
 * `key` is where the definition sits in the user's `collections`. It is not
 * always `name`, and the generated `.d.ts` looks the definition up by it.
 */
export type ResolvedCollection = CollectionDefinition & { name: string; key: string }

/**
 * What an `afterBuild` hook receives.
 *
 * For the work that needs every document at once — a search index, a feed,
 * tag counts — which no single transform can see.
 */
export interface AfterBuildContext {
  /**
   * Every document in a collection, exactly as the generated modules hold it:
   * validated, transformed and sorted. Pass the definition — `documents(posts)`
   * — to keep its type; a name works too, typed loosely.
   */
  documents<C extends CollectionRef>(collection: C): DocumentOf<C>[]
  /** The name of every collection in the build. */
  readonly collections: readonly string[]
  /**
   * Write a file, relative to the project root, and return its absolute path.
   *
   * Skipped when the bytes are unchanged, so a dev server watching it does not
   * reload for nothing. Written atomically, so nothing ever reads half of it.
   * Ignored by contentmap's own watcher, so writing it cannot start another
   * build. Refuses a path outside the project.
   */
  writeFile(path: string, content: string | Uint8Array): Promise<string>
  /** The project root — the directory the config resolves its paths against. */
  readonly root: string
  logger: Logger
}

/**
 * See `UserConfig.afterBuild`. A hook may return a promise, which is awaited;
 * whatever it resolves to is ignored, so `ctx => ctx.writeFile(…)` is a hook.
 */
export type AfterBuildHook = (context: AfterBuildContext) => unknown

export interface UserConfig {
  collections: Record<string, CollectionDefinition>
  root?: string
  output?: OutputOptions
  parsers?: readonly Parser[]
  /** Markdown renderer. Without one, `ctx.markdown()` is a build error. */
  renderer?: Renderer
  /** Image measurement. Without one, `ctx.image()` is a build error. */
  images?: ImageProcessor
  /** MDX compiler, from `@contentmap/mdx`. Powers `ctx.mdx()`. */
  mdx?: MdxCompiler
  /** Extensions treated as copyable assets. Defaults to a broad allowlist. */
  assetExtensions?: readonly string[]
  concurrency?: number
  /** Parallel file reads. Defaults to 64, the measured optimum. */
  readConcurrency?: number
  onValidationError?: Severity
  onUnknownField?: Severity
  /**
   * What a remote record that merely looks like it holds a credential does
   * to the build. Default `warn`.
   *
   * Records from a loader are screened before they are written to the output
   * and the remote cache. One containing a value the build knows is secret,
   * an environment variable whose name looks secret or a credential the
   * loader sent (`http()` headers, `ctx.secret()`), always fails the build
   * with a `SecretLeakError`. One that only has a credential's shape, such as
   * API documentation that says `Authorization: Bearer YOUR_API_TOKEN`, is a
   * `CM_SECRET_PATTERN` warning under `warn`, is not reported under `ignore`,
   * and fails the build with a `SecretLeakError` under `fail`, which is what
   * every shape did before 1.3.
   */
  onSecretPattern?: SecretPatternPolicy
  /**
   * Run after every build that succeeds — the first, and each rebuild in
   * watch mode — with every collection's documents in hand.
   *
   * It runs inside the build, so `contentmap build`, `contentmap dev` and
   * every framework integration run it the same way. A hook that throws fails
   * the build like any other error; several run in order, and one failing
   * does not stop the others. Skipped by `contentmap check`, which writes
   * nothing, and after a failed build, whose documents are incomplete.
   */
  afterBuild?: AfterBuildHook | readonly AfterBuildHook[]
}

export interface ResolvedOutput {
  dir: string
  /**
   * Where incremental caches live. Defaults to `<dir>/.cache`.
   *
   * Relocatable because CI mounts a cache volume, and because a bundler that
   * cleans its own output directory should not be able to take the cache with
   * it.
   */
  cacheDir: string
  assets: string
  assetsBase: string
  assetsName: string
  format: EmitFormat
  types: 'trampoline' | 'explicit' | false
  jsonSchema: boolean
  clean: boolean
}

export interface ResolvedConfig {
  dryRun: boolean
  frozen: boolean
  /** Whether this build includes drafts. See `CollectionDefinition.draft`. */
  drafts: boolean
  root: string
  configPath: string
  /** Files whose change should reload the config. */
  configDeps: readonly string[]
  /**
   * sha256 over the config source, its local imports and the nearest
   * lockfile at or above the root, so upgrading a plugin is a config change.
   * Namespaces the cache.
   */
  configDigest: string
  collections: Record<string, ResolvedCollection>
  output: ResolvedOutput
  parsers: readonly Parser[]
  renderer: Renderer | undefined
  images: ImageProcessor | undefined
  mdx: MdxCompiler | undefined
  assetExtensions: readonly string[]
  concurrency: number
  readConcurrency: number
  onValidationError: Severity
  onUnknownField: Severity
  onSecretPattern: SecretPatternPolicy
  afterBuild: readonly AfterBuildHook[]
}

/** One document as it exists after parse + validate. */
export interface StoreEntry {
  id: string
  collection: string
  digest: string
  data: Record<string, unknown>
  meta: DocumentMeta
  mtimeMs: number
  /** Byte length, paired with mtimeMs so a same-millisecond rewrite is seen. */
  size: number
  /** Set on a draft, which is only ever here when the build includes them. */
  draft?: true
  /** Emitted asset filenames this document owns. */
  assets?: readonly string[]
  /** Files this document referenced, so a changed asset invalidates it. */
  assetDeps?: readonly { path: string; digest: string; mtimeMs: number; size: number }[]
  /** Documents this one referenced, so editing a target invalidates it. */
  refDeps?: readonly { collection: string; id: string; digest: string }[]
  /**
   * External files a transform declared, with their digests.
   *
   * Tracked exactly like asset dependencies: they take part in `emitKey`, so a
   * change to one produces different output and is actually written. Recording
   * only the paths would re-run the transform and then skip the write, because
   * the source document itself is untouched.
   */
  watchDeps?: readonly { path: string; digest: string; mtimeMs: number; size: number }[]
  /**
   * Digest of everything the emitted output depends on.
   *
   * NOT the same as `digest`, which covers only the source file. A document
   * whose image changed produces different output from an identical source, so
   * skipping the write on the source digest alone leaves the page pointing at a
   * fingerprint that no longer exists on disk.
   */
  emitKey: string
}

export interface BuildResult {
  collections: number
  /** Documents emitted. */
  documents: number
  /** Documents considered, including those dropped by errors. */
  scanned: number
  errors: number
  warnings: number
  /**
   * Documents their collection's `draft` option calls drafts, and whether this
   * build included them. Left out, they are not counted in `documents`.
   */
  drafts: { readonly found: number; readonly included: boolean }
  durationMs: number
  cacheHits: number
  diagnostics: readonly Diagnostic[]
  /**
   * Wall-clock milliseconds per phase, for `--verbose`.
   *
   * Cumulative across concurrent work rather than a partition of `durationMs`:
   * sixty-four files parse at once, so these overlap each other and overshoot
   * the total. They answer "which phase dominates", not "where did the
   * wall-clock go".
   */
  phases: Readonly<Record<string, number>>
}

export interface BuilderOptions {
  config?: string
  /** Incremental cache location. Defaults to `<outDir>/.cache`. */
  cacheDir?: string
  /** Refuse network access; remote collections must be satisfied from cache. */
  frozen?: boolean
  /**
   * Include the documents their collection's `draft` option calls drafts.
   *
   * Left undefined, `contentmap dev` and a framework's dev server include
   * them, and everything else leaves them out.
   */
  drafts?: boolean | undefined
  root?: string
  outDir?: string
  concurrency?: number
  format?: EmitFormat
  clean?: boolean
  onValidationError?: Severity
  /** Validate only — collect, parse and check, but write nothing. Powers `check`. */
  dryRun?: boolean
}

export interface BuildOptions {
  /** Paths the watcher saw change, relative to each collection. */
  changed?: ReadonlySet<string>
  /** Collections to refetch regardless of their revalidate window. */
  forceLoaders?: ReadonlySet<string>
  /** Payload forwarded to loaders as `refreshContext`. */
  refreshContext?: Record<string, unknown>
}

export interface RefreshOptions {
  /** Limit the refresh to these collections. Default: all. */
  loaders?: readonly string[]
  /** Reaches the loader as `refreshContext`. */
  context?: Record<string, unknown>
}

export type BuilderEvent =
  | { type: 'build:start' }
  | { type: 'build:end'; result: BuildResult }
  | { type: 'diagnostic'; diagnostic: Diagnostic }
  | { type: 'config:loaded'; path: string }
  | { type: 'watch:change'; path: string }
  | { type: 'log'; level: 'info' | 'warn' | 'debug'; message: string }
