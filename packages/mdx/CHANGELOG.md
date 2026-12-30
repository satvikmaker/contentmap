# @contentmap/mdx

## 2.0.0

### Patch Changes

- 2c8b336: - A heading written as JSX, `<h2>Usage</h2>`, has the id its entry in `ctx.toc()` links to.
  - `mdx({ assets: true })` copies the images in a `srcSet`.
  - `id={'setup'}`, `aria-hidden` and `aria-hidden={true}` are read like the plain attributes.
  - An error in an MDX file names its line and column whatever caused it, not only for an unclosed tag.
- d238974: Files in `data-srcset`, `imagesrcset`, `xlink:href` and the `data` of an `<object>` are copied and rewritten like those in `src` and `srcset`.
- Updated dependencies [2c8b336]
- Updated dependencies [349ca5e]
- Updated dependencies [282db1f]
- Updated dependencies [130373c]
- Updated dependencies [3453bbf]
- Updated dependencies [c19624d]
- Updated dependencies [babbe59]
- Updated dependencies [1446afb]
- Updated dependencies [b6aa445]
- Updated dependencies [ddbfd2b]
- Updated dependencies [5cc9a8c]
- Updated dependencies [bbb7357]
- Updated dependencies [4cc04a6]
- Updated dependencies [03c55c1]
- Updated dependencies [a8ff1c7]
- Updated dependencies [66acb0b]
- Updated dependencies [2298c78]
- Updated dependencies [a1849f3]
- Updated dependencies [a031693]
- Updated dependencies [ff58189]
- Updated dependencies [ac1349c]
- Updated dependencies [29a30a4]
- Updated dependencies [aa106e9]
- Updated dependencies [eb80424]
- Updated dependencies [f02b32a]
- Updated dependencies [7aa6134]
- Updated dependencies [d238974]
- Updated dependencies [5bd161f]
- Updated dependencies [2c8b336]
- Updated dependencies [95b57ef]
- Updated dependencies [265ca3e]
- Updated dependencies [6733d19]
- Updated dependencies [5195b2a]
- Updated dependencies [7cde878]
- Updated dependencies [c4150de]
- Updated dependencies [a10c1c4]
- Updated dependencies [ba02990]
- Updated dependencies [0679347]
- Updated dependencies [eb80424]
- Updated dependencies [08f5f7d]
- Updated dependencies [a46af90]
- Updated dependencies [2187c1e]
- Updated dependencies [810be07]
  - contentmap@2.0.0

## 1.6.0

### Minor Changes

- be02807: MDX documents get what Markdown ones have.

  - `ctx.plain()`, `ctx.excerpt()`, `ctx.toc()` and `ctx.readingTime()` read an `.mdx` document as compiled, after your plugins, instead of its source as Markdown. No import lines in excerpts, and the contents list has the ids `rehype-slug` gave. No `renderer` is needed.
  - `mdx({ assets: true })` copies the images and files a document refers to and points the page at the copies, with an image's width and height.
  - `mdx({ format: 'mdx' })` reads `.md` files as MDX, for content that keeps its components there.
  - With `compat: 'mdx-bundler'`, editing a component that a page imports rebuilds the page.
  - `minify` no longer escapes text outside ASCII, which made a Russian page 1.7 times its size.

  For a compiler of your own, `MdxCompiler.compile()` is handed an `MdxHost` as its third argument, and `toHtml()` is a new optional method.

### Patch Changes

- Updated dependencies [be02807]
- Updated dependencies [be02807]
- Updated dependencies [be02807]
- Updated dependencies [be02807]
  - contentmap@1.6.0

## 1.5.0

### Patch Changes

- Updated dependencies [c05751f]
- Updated dependencies [a47177b]
  - contentmap@1.5.0

## 1.4.2

### Patch Changes

- Updated dependencies
  - contentmap@1.4.2

## 1.4.1

### Patch Changes

- Updated dependencies [1c6b5b2]
  - contentmap@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [77d3362]
  - contentmap@1.4.0

## 1.3.0

### Patch Changes

- f378299: MDX that imports works under `compat: 'mdx-bundler'`, output no longer carries the build machine's paths, and errors point at the line in the file.

  - **`compat: 'mdx-bundler'` with an `import`.** Any document that imported something broke under compat mode: a SyntaxError in `run()` and `getMDXComponent`, or an esbuild failure with `minify: true`. A document with imports is now bundled at build time with esbuild, as mdx-bundler did. React and the JSX runtime are left external, so the same string renders through `run(code, { ...runtime, React })` and through mdx-bundler's `getMDXComponent`, minified or not. This needs `esbuild` installed, and the error says so if it is missing. A document without imports compiles as before.
  - **No build-machine paths in the output.** Every compiled document embedded `file:///<your project>/content/...` as its `baseUrl`. That leaked the machine's directory layout, made two checkouts produce different output, and pointed relative imports at a file that does not exist where the page renders. Every document is now compiled with the fixed base `file:///`, so the output is the same on every machine and `run(code, runtime)` still needs no `baseUrl`.
    - **Behaviour change:** a relative import (`import { Note } from './note.js'`) in the default mode now fails the build, naming the import and its line, with a hint to pass the component in, import it from a package, or use `compat: 'mdx-bundler'`. It used to compile to a URL that could only fail at render time.
  - **`development: true`** is documented: it emits `jsxDEV` calls, so `run()` needs `react/jsx-dev-runtime`, and the README shows how.
  - **Error positions** now count from the top of the file, frontmatter included. They counted from the body, so `(1:1)` could mean line 5. That covers a relative import too, which is reported on its own line rather than on the first import of its block, and an import that `compat: 'mdx-bundler'` cannot bundle: esbuild's `post.mdx:2:19` for an import on line 6 is now `Could not resolve "./gone.jsx" (line 6)`. An error inside an imported file keeps esbuild's position in that file.
  - **A top-level `await` under `compat: 'mdx-bundler'` fails the build**, naming its line. `getMDXComponent` runs the code synchronously, so the document could never render in that mode, and it used to build and then throw a SyntaxError on every page, `run()` included. The default mode still supports it through `run()`.
  - The README states that images in an MDX body are not copied yet. Its Use example keeps the compiled `code` out of the index with `heavy`, and its install-size figure is the current 8.6 MB.

- ed3e42e: Packages no longer ship sourcemaps, which were most of what they published. `contentmap` goes from 634.6 KB to 253.2 KB unpacked and `@contentmap/migrate` from 288.8 KB to 105.1 KB. The declaration maps pointed at `src/`, which was never published, so they could not resolve. The JavaScript in `dist/` is unminified ESM, so a stack trace into it stays readable without a map.

  Every package now names its author, Satvik Jagannath, in `package.json`, and the root `package.json` points at the right repository.

- Updated dependencies [6a6d738]
- Updated dependencies [14b0ece]
- Updated dependencies [ed3e42e]
- Updated dependencies [d0f19a5]
- Updated dependencies [f0f51d2]
  - contentmap@1.3.0

## 1.2.1

### Patch Changes

- Updated dependencies [a65f7b6]
  - contentmap@1.2.1

## 1.2.0

### Patch Changes

- Updated dependencies [276cd18]
  - contentmap@1.2.0

## 1.1.0

### Minor Changes

- e1ef21b: `mdx({ compat: 'mdx-bundler' })` makes compiled MDX run under mdx-bundler's `getMDXComponent` as well as under `run()`. contentlayer and content-collections pages render `body.code` that way — `useMDXComponent` from next-contentlayer, pliny's `MDXLayoutRenderer` — so a migrated site keeps rendering without a single page changing.
- 395df94: New `minify` option: `mdx({ minify: true })` runs the compiled output through esbuild.

  Nothing reads that JavaScript — it is written to disk and handed to a bundler — and unminified it is roughly 2.5× the size. Migrating [neobrutalism-components](https://github.com/ekmas/neobrutalism-components), one page compiled to 52,316 characters here against 20,693 from Velite, which has always minified, and the 54-document corpus wrote 7.69 MB against 3.04 MB. With the option on it writes 3.30 MB and every one of the 53 prerendered pages still renders identically.

  esbuild is an **optional peer**, the same bargain `@contentmap/unified` makes for `rehype-raw`: leave the option off and nothing about your install changes. It composes with `compat: 'mdx-bundler'`, which is minified along with the wrapper.

### Patch Changes

- Updated dependencies [07dce53]
- Updated dependencies [375b075]
- Updated dependencies [3e5a180]
- Updated dependencies [07dce53]
- Updated dependencies [abd668a]
  - contentmap@1.1.0

## 1.0.1

### Patch Changes

- Updated dependencies
  - contentmap@1.0.1

## 1.0.0

### Patch Changes

- Updated dependencies
  - contentmap@1.0.0

## 0.5.2

### Patch Changes

- Updated dependencies
  - contentmap@0.5.2

## 0.5.1

### Patch Changes

- Updated dependencies
  - contentmap@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies
  - contentmap@0.5.0

## 0.4.1

### Patch Changes

- Updated dependencies
  - contentmap@0.4.1

## 0.4.0

### Patch Changes

- Updated dependencies
  - contentmap@0.4.0
