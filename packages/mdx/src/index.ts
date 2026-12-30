import { readFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { compile } from '@mdx-js/mdx'
import type { MdxCompiler, MdxHost, RenderInput } from 'contentmap'
import { copyAssets } from './assets.ts'
import { nameHeadings, textAsHtml } from './text.ts'

export interface MdxOptions {
  /** remark plugins, applied before the MDX AST is turned into JSX. */
  remarkPlugins?: readonly unknown[]
  /** rehype plugins, applied to the HTML AST. */
  rehypePlugins?: readonly unknown[]
  /** recma plugins, applied to the resulting JavaScript AST. */
  recmaPlugins?: readonly unknown[]
  /**
   * How to read a document. `'detect'`, the default, reads a `.md` file as
   * plain Markdown, where JSX and expressions are not syntax and are dropped,
   * and any other as MDX. `'mdx'` reads every document as MDX, for content
   * that keeps its components in `.md` files.
   */
  format?: 'detect' | 'mdx' | 'md'
  /**
   * Copy the files a document refers to with a relative URL, as
   * `ctx.markdown()` does: `![](./cover.png)` becomes the public URL of the
   * copy, with the image's width and height. HTML elements only, whether
   * written as Markdown or as `<img src="./cover.png" />`. Default false,
   * which leaves every URL as written.
   */
  assets?: boolean
  /**
   * Development build: adds source positions so errors point at the `.mdx`
   * file rather than at generated code.
   */
  development?: boolean
  /**
   * Make the output run under mdx-bundler's `getMDXComponent` as well.
   *
   * contentlayer and content-collections compiled with mdx-bundler, and the
   * pages built on them render with `getMDXComponent(code)` or a hook wrapping
   * it — `useMDXComponent` from next-contentlayer, pliny's
   * `MDXLayoutRenderer`. That calls the code with React, ReactDOM and the JSX
   * runtime as *named parameters*, where `run()` passes the runtime as the
   * first argument. With `'mdx-bundler'` the code accepts either, so a
   * migrated site keeps rendering without touching a page, and `run()` still
   * works.
   *
   * A document that imports is bundled with esbuild, as mdx-bundler bundled
   * it: the imports resolve from the file's directory at build time, and
   * React stays outside the bundle. That needs `esbuild` installed; a
   * document without an import does not.
   */
  compat?: 'mdx-bundler'
  /**
   * Minify the compiled output with esbuild.
   *
   * The compiler emits readable JavaScript, and for MDX that is mostly dead
   * weight: nothing reads it, every byte is written to disk and handed to a
   * bundler. velite has always minified, and the gap is not small — migrating a
   * 54-document site, one page came out 52,316 characters here against 20,693
   * there, and the whole corpus wrote 2.5× more.
   *
   * esbuild is an optional peer rather than a dependency, which is the bargain
   * `@contentmap/unified` makes for rehype-raw: a project that does not ask for
   * this never installs it, and the install footprint of everyone else is
   * unchanged.
   */
  minify?: boolean
}

/**
 * MDX compiler for contentmap.
 *
 * Emits a JavaScript **function body**, not a component, because a build can
 * only write data and a component does not exist until a JSX runtime has
 * evaluated it. The string goes into your document like any other field; the
 * consumer turns it into a component with `run()` and their own runtime:
 *
 * ```ts
 * import { run } from '@mdx-js/mdx'
 * import * as runtime from 'react/jsx-runtime'
 *
 * const { default: Content } = await run(doc.code, runtime)
 * ```
 *
 * `run` evaluates JavaScript, which is how every tool in this space renders
 * MDX — contentlayer, velite and content-collections all ship the same
 * function-body string. contentmap's own runtime still contains no `eval` and
 * is unaffected: this is opt-in, lives in its own package, and a project that
 * never imports it never pays for it.
 */
/** The base every function body is compiled with. See `compile`. */
const MACHINE_INDEPENDENT_BASE = 'file:///'

export function mdx(options: MdxOptions = {}): MdxCompiler {
  // `ctx.mdx()` and `ctx.toc()` for one document are one compile. Core hands
  // both the same input object, which is gone once the document is built.
  const known = new WeakMap<RenderInput, Promise<Read>>()
  const once = (input: RenderInput): Promise<Read> => {
    let reading = known.get(input)
    if (!reading) {
      reading = read(input, options)
      known.set(input, reading)
    }
    return reading
  }

  return {
    name: 'mdx',
    async toHtml(input: RenderInput): Promise<string | undefined> {
      return isMdx(input, options) ? (await once(input)).html : undefined
    },
    async compile(input: RenderInput, callOptions?: unknown, host?: MdxHost): Promise<string> {
      const merged = { ...options, ...(callOptions as MdxOptions | undefined) }
      // Files are copied only for a document whose code is used, so one read
      // for its text alone is a separate compile.
      const copying = merged.assets === true && host !== undefined
      const reading =
        callOptions === undefined && !copying ? once(input) : read(input, merged, host)
      if (callOptions === undefined) known.set(input, reading)
      const { body, imports, awaits, program } = await reading
      // getMDXComponent calls the code and uses what it returns, so nothing
      // in it can be waited for. Without this the build passed and every
      // renderer, run() included, threw a SyntaxError from the wrapper.
      if (merged.compat === 'mdx-bundler' && awaits.length > 0) {
        throw new TopLevelAwaitError(awaits[0])
      }
      if (merged.compat === 'mdx-bundler' && imports.length > 0) {
        // mdx-bundler bundled what an MDX file imports, and nothing else can
        // make an import render under a synchronous `getMDXComponent`: the
        // function body turns it into `await import()`. Compiled as a module
        // instead, with the specifiers as written for esbuild to resolve from
        // the file's own directory.
        return await bundled(await program(), input.path, merged.minify ?? false, imports, host)
      }
      // A package or a URL resolves the same wherever the page renders. A
      // file next to the document only exists where it was built.
      const relative = imports.find(({ source }) => /^\.{0,2}\//.test(source))
      if (relative) throw new RelativeImportError(relative)
      const compatible = merged.compat === 'mdx-bundler' ? bundlerCompatible(body) : body
      // After the wrapper, so the wrapper is minified too and there is one
      // pass rather than two.
      return merged.minify ? await minified(compatible) : compatible
    }
  }
}

/** One document, compiled. */
interface Read {
  body: string
  imports: readonly Import[]
  awaits: readonly (number | undefined)[]
  /** What it shows, after every plugin. */
  html: string
  /** The same document as a module, for a bundler to resolve its imports. */
  program: () => Promise<string>
}

async function read(input: RenderInput, options: MdxOptions, host?: MdxHost): Promise<Read> {
  const imports: Import[] = []
  const awaits: (number | undefined)[] = []
  let html = ''
  // MDX bakes `baseUrl` into a function body that imports anything, and
  // without one `run()` must be given it or throws. The document's own
  // URL, as 1.2.1 used, put the build machine's directory into every such
  // document. A fixed `file:///` names no machine and keeps `run(code,
  // runtime)` working with no `baseUrl`. It never resolves anything that
  // matters: MDX leaves bare and `node:` specifiers and full URLs as
  // written, and the relative ones it would resolve against it are
  // refused by `compile`. Not for `program`, where MDX would resolve
  // `./note.jsx` against it before esbuild could bundle the real file.
  const settings = (outputFormat: 'function-body' | 'program', last: readonly unknown[]) => ({
    outputFormat,
    format: options.format ?? 'detect',
    ...(outputFormat === 'function-body' ? { baseUrl: MACHINE_INDEPENDENT_BASE } : {}),
    development: options.development ?? false,
    ...(options.remarkPlugins ? { remarkPlugins: options.remarkPlugins as never } : {}),
    // Last, so ours also see what a user's plugin added.
    rehypePlugins: [
      ...(options.rehypePlugins ?? []),
      ...(options.assets && host ? [copyAssets(host)] : []),
      nameHeadings,
      ...last
    ] as never,
    ...(options.recmaPlugins ? { recmaPlugins: options.recmaPlugins as never } : {})
  })
  // The path is passed so plugins and error messages can name the real
  // file rather than an anonymous buffer.
  const source = { value: await asInFile(input), path: input.path }
  // Here, because the compiler goes on to turn this tree into JavaScript.
  const show = () => (tree: unknown) => {
    html = textAsHtml(tree)
  }
  const body = String(
    await compile(source, settings('function-body', [collectEsm(imports, awaits), show])).catch(
      withPlace
    )
  )
  return {
    body,
    imports,
    awaits,
    html,
    program: async () => String(await compile(source, settings('program', [])))
  }
}

/**
 * An error from the compiler or a plugin, with its place in the message.
 *
 * It is on the error as `line` and `column`, which a build report does not
 * look at. MDX writes it into the text for an unclosed tag and nothing else,
 * so a stray brace was reported with the name of the file alone.
 */
function withPlace(error: unknown): never {
  if (error instanceof Error && !/\(\d+:\d+/.test(error.message)) {
    const { line, column } = error as { line?: number; column?: number }
    if (line !== undefined && column !== undefined) error.message += ` (${line}:${column})`
  }
  throw error
}

/** Is this document known to be MDX, which the renderer could not read? */
const isMdx = (input: RenderInput, { format = 'detect' }: MdxOptions): boolean =>
  format === 'mdx' || (format === 'detect' && /\.mdx$/i.test(input.path))

/**
 * The body, on the lines it occupies in its file.
 *
 * Core hands over the body with the frontmatter stripped and the whole thing
 * trimmed, so every position MDX reports — a parse error, a dev-mode source
 * location, a plugin's `node.position` — counted from the first line of the
 * body rather than the file. Leading blank lines put it back where it was and
 * change nothing in the output. A document that is not a file on disk, such
 * as one a loader made, is compiled as it is.
 */
async function asInFile(input: RenderInput): Promise<string> {
  if (input.body === '') return input.body
  let file: string
  try {
    file = await readFile(input.path, 'utf8')
  } catch {
    return input.body
  }
  // The body is the trimmed tail of the file, so its last occurrence is it.
  const at = file.lastIndexOf(input.body)
  if (at <= 0) return input.body
  let lines = 0
  for (let i = file.indexOf('\n'); i !== -1 && i < at; i = file.indexOf('\n', i + 1)) lines++
  return '\n'.repeat(lines) + input.body
}

interface Import {
  source: string
  line: number | undefined
}

/**
 * Record the source of every `import` and `export … from` in the document,
 * and the line of every top-level `await` in its ESM.
 *
 * Read from the tree rather than the output, where an `await import(` could
 * as easily be a code sample. ESM only ever sits at the top level of MDX.
 */
function collectEsm(into: Import[], awaits: (number | undefined)[]) {
  return () => (tree: { children?: readonly unknown[] }) => {
    for (const child of tree.children ?? []) {
      const node = child as {
        type?: string
        position?: { start: { line: number } }
        data?: { estree?: { body?: readonly unknown[] } }
      }
      if (node.type !== 'mdxjsEsm') continue
      for (const statement of node.data?.estree?.body ?? []) {
        const { type, source, loc } = statement as {
          type: string
          source?: { value?: unknown } | null
          loc?: { start: { line: number } }
        }
        if (
          (type === 'ImportDeclaration' ||
            type === 'ExportAllDeclaration' ||
            type === 'ExportNamedDeclaration') &&
          typeof source?.value === 'string'
        ) {
          // The statement's own line. Consecutive import lines are one ESM
          // node, so the node's line is the first import's, whichever this is.
          into.push({ source: source.value, line: loc?.start.line ?? node.position?.start.line })
        }
        const awaited = topLevelAwait(statement)
        if (awaited !== false) awaits.push(awaited ?? node.position?.start.line)
      }
    }
  }
}

/**
 * The line of the first `await` in a statement that is not inside a
 * function, `undefined` for one with no location, or false for none.
 *
 * Only a function starts a new scope for `await`: a class field or static
 * block may not contain one at all, and a method is a function.
 */
function topLevelAwait(node: unknown): number | undefined | false {
  if (node === null || typeof node !== 'object') return false
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = topLevelAwait(item)
      if (found !== false) return found
    }
    return false
  }
  const { type, loc } = node as { type?: unknown; loc?: { start: { line: number } } }
  if (
    type === 'FunctionDeclaration' ||
    type === 'FunctionExpression' ||
    type === 'ArrowFunctionExpression'
  ) {
    return false
  }
  if (
    type === 'AwaitExpression' ||
    (type === 'ForOfStatement' && (node as { await?: unknown }).await)
  ) {
    return loc?.start.line
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'range' || key === 'position' || key === 'data') continue
    const found = topLevelAwait(value)
    if (found !== false) return found
  }
  return false
}

class TopLevelAwaitError extends Error {
  override readonly name = 'TopLevelAwaitError'
  readonly hint =
    'Compute the value in the transform and pass it in as a prop, or leave compat off if every page renders with run().'
  constructor(line: number | undefined) {
    super(
      `Top-level await${line === undefined ? '' : ` (line ${line})`} cannot run under ` +
        "compat: 'mdx-bundler': getMDXComponent calls the code synchronously, so nothing in it can be awaited."
    )
  }
}

class RelativeImportError extends Error {
  override readonly name = 'RelativeImportError'
  readonly hint =
    "Pass the component in when rendering, <Content components={{ Note }} />, import it from a package, or set compat: 'mdx-bundler', which bundles imports at build time (with esbuild)."
  constructor({ source, line }: Import) {
    super(
      `Relative import "${source}"${line === undefined ? '' : ` (line ${line})`} is not supported: ` +
        'compiled MDX imports at render time, where this file is not.'
    )
  }
}

interface Esbuild {
  transform(
    code: string,
    options: { minify: boolean; loader: 'js'; charset: 'utf8' }
  ): Promise<{ code: string }>
  build(options: Record<string, unknown>): Promise<{ outputFiles: { text: string }[] }>
}

async function loadEsbuild(why: string): Promise<Esbuild> {
  return (await import('esbuild').catch(() => {
    throw new Error(why)
  })) as unknown as Esbuild
}

/**
 * Minify a function body.
 *
 * `loader: 'js'` with no `format` is what keeps this valid: the output is a
 * function body, not a module, so it carries a top-level `return` and reads
 * `arguments[0]`. Told the code was ESM, esbuild rejects both — and an
 * `import` in the document makes it ESM, because `await` at the top level is
 * only legal there. So the body is minified as the async function `run()`
 * evaluates it as, and taken back out of it.
 */
async function minified(code: string): Promise<string> {
  const esbuild = await loadEsbuild(
    'minify requires the `esbuild` package. Install it, or leave the option off.'
  )
  const { code: out } = await esbuild.transform(`async function ${HOLDER}(){\n${code}\n}`, {
    minify: true,
    loader: 'js',
    // Left out, esbuild writes every character outside ASCII as an escape,
    // six bytes for a Cyrillic letter's two: the page grew instead.
    charset: 'utf8'
  })
  const open = `async function ${HOLDER}(){`
  const end = out.trimEnd()
  if (!end.startsWith(open) || !end.endsWith('}')) {
    throw new Error('@contentmap/mdx: esbuild minified the function body into an unexpected shape')
  }
  return end.slice(open.length, -1)
}

/** A name no document declares, so the minifier leaves it alone. */
const HOLDER = '__contentmapMdxBody'

/** What an MDX file's imports of React resolve to once bundled. */
const GLOBALS: Record<string, string> = {
  react: '_cm_react',
  'react-dom': '_cm_react_dom',
  'react/jsx-runtime': '_cm_runtime',
  'react/jsx-dev-runtime': '_cm_runtime'
}

/**
 * Bundle an MDX module and everything it imports into a function body.
 *
 * What mdx-bundler did: esbuild resolves the imports from the file's own
 * directory, at build time, and React stays outside the bundle so the page's
 * copy is the one used. Unlike mdx-bundler's output, this also runs under
 * `run()`: the runtime comes from `_jsx_runtime` when `getMDXComponent` names
 * it, and from the first argument otherwise, as with the plain wrapper.
 * `React` and `ReactDOM` are the ones `getMDXComponent` passes in; under
 * `run()`, a component that imports React itself needs `React` passed in the
 * same options as the runtime.
 */
async function bundled(
  program: string,
  path: string,
  minify: boolean,
  imports: readonly Import[],
  host: MdxHost | undefined
): Promise<string> {
  const esbuild = await loadEsbuild(
    "compat: 'mdx-bundler' bundles what an MDX file imports, as mdx-bundler did, and that " +
      'requires the `esbuild` package. Install it.'
  )
  const directory = dirname(path)
  const sourcefile = basename(path)
  const building = esbuild.build({
    stdin: { contents: program, resolveDir: directory, sourcefile, loader: 'js' },
    // Paths in the bundle's comments are relative to this, so none of them
    // names a directory on the machine that built it.
    absWorkingDir: directory,
    bundle: true,
    write: false,
    format: 'iife',
    globalName: '_mdxModule',
    // Components written as `.js` with JSX in them are the norm in the
    // projects this mode exists for, and JSX is a superset of JS.
    loader: { '.js': 'jsx' },
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production') },
    minify,
    charset: 'utf8',
    logLevel: 'silent',
    plugins: [
      {
        name: 'contentmap-mdx-globals',
        setup(build: {
          onResolve(
            options: { filter: RegExp },
            callback: (args: { path: string }) => { path: string; namespace: string }
          ): void
          onLoad(
            options: { filter: RegExp; namespace: string },
            callback: (args: { path: string }) => { contents: string; loader: 'js' } | undefined
          ): void
        }) {
          // What is bundled is part of this document. As each file is read,
          // not from the finished bundle, so that one with a syntax error is
          // watched too, and fixing it is seen.
          build.onLoad({ filter: /.*/, namespace: 'file' }, args => {
            if (!/[\\/]node_modules[\\/]/.test(args.path)) host?.addWatchFile(args.path)
            return undefined
          })
          build.onResolve({ filter: /^(react|react-dom|react\/jsx-(dev-)?runtime)$/ }, args => ({
            path: args.path,
            namespace: 'contentmap-global'
          }))
          build.onLoad({ filter: /.*/, namespace: 'contentmap-global' }, args => ({
            contents: `module.exports = ${GLOBALS[args.path]}`,
            loader: 'js'
          }))
        }
      }
    ]
  })
  const { outputFiles } = await building.catch((error: unknown) => {
    throw onLines(error, sourcefile, imports)
  })
  return (
    'var _cm_runtime = typeof _jsx_runtime === "undefined" ? arguments[0] : _jsx_runtime;\n' +
    'var _cm_react = typeof React === "undefined" ? _cm_runtime.React : React;\n' +
    'var _cm_react_dom = typeof ReactDOM === "undefined" ? _cm_runtime.ReactDOM : ReactDOM;\n' +
    outputFiles[0]!.text +
    '\nreturn _mdxModule;\n'
  )
}

interface EsbuildMessage {
  text: string
  location?: {
    file: string
    line: number
    column: number
    length: number
    lineText: string
  } | null
}

/**
 * esbuild's failure, with what it says about the document put on the
 * document's lines.
 *
 * esbuild bundles the module MDX compiled, not the file, so an import it
 * could not resolve or load was reported at a line of that module: an import
 * on line 5 of `post.mdx`, under its frontmatter, came out as `post.mdx:2:19`.
 * The import is found by its specifier and given the line it has in the file.
 * An error inside an imported file is reported in that file, where esbuild's
 * position is already right.
 */
function onLines(error: unknown, sourcefile: string, imports: readonly Import[]): unknown {
  const messages = (error as { errors?: EsbuildMessage[] } | null)?.errors
  if (!Array.isArray(messages) || messages.length === 0) return error
  const lines = messages.map(({ text, location }) => {
    if (!location) return text
    if (location.file !== sourcefile) {
      return `${location.file}:${location.line}:${location.column}: ${text}`
    }
    const specifier = location.lineText
      .slice(location.column, location.column + location.length)
      .replace(/^['"]|['"]$/g, '')
    const line = imports.find(({ source }) => source === specifier)?.line
    return line === undefined ? text : `${text} (line ${line})`
  })
  return new Error(lines.join('\n'), { cause: error })
}

/**
 * Wrap a function body so it runs under both calling conventions.
 *
 * `run()` evaluates the body with the runtime as `arguments[0]`.
 * `getMDXComponent` evaluates it with `React, ReactDOM, _jsx_runtime, …` as
 * named parameters, so `arguments[0]` is React — which has no `jsx` — and the
 * page throws. The whole body moves into an inner function that is handed
 * whichever runtime is present. Rewriting the `arguments[0]` it reads instead
 * would also rewrite any code sample in the document that mentions it.
 */
function bundlerCompatible(body: string): string {
  return (
    'return (function () {\n' +
    body +
    '\n})(typeof _jsx_runtime === "undefined" ? arguments[0] : _jsx_runtime)\n'
  )
}

export default mdx
