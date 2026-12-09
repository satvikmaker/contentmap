---
'@contentmap/mdx': patch
---

MDX that imports works under `compat: 'mdx-bundler'`, output no longer carries the build machine's paths, and errors point at the line in the file.

- **`compat: 'mdx-bundler'` with an `import`.** Any document that imported something broke under compat mode: a SyntaxError in `run()` and `getMDXComponent`, or an esbuild failure with `minify: true`. A document with imports is now bundled at build time with esbuild, as mdx-bundler did. React and the JSX runtime are left external, so the same string renders through `run(code, { ...runtime, React })` and through mdx-bundler's `getMDXComponent`, minified or not. This needs `esbuild` installed, and the error says so if it is missing. A document without imports compiles as before.
- **No build-machine paths in the output.** Every compiled document embedded `file:///<your project>/content/...` as its `baseUrl`. That leaked the machine's directory layout, made two checkouts produce different output, and pointed relative imports at a file that does not exist where the page renders. No `baseUrl` is compiled in any more.
  - **Behaviour change:** a document that imports a package resolves it at render time, so pass `baseUrl` to `run()`, as the README shows.
  - **Behaviour change:** a relative import (`import { Note } from './note.js'`) in the default mode now fails the build, naming the import and its line, with a hint to pass the component in, import it from a package, or use `compat: 'mdx-bundler'`. It used to compile to a URL that could only fail at render time.
- **`development: true`** is documented: it emits `jsxDEV` calls, so `run()` needs `react/jsx-dev-runtime`, and the README shows how.
- **Error positions** now count from the top of the file, frontmatter included. They counted from the body, so `(1:1)` could mean line 5.
- The README states that images in an MDX body are not copied yet. Its Use example keeps the compiled `code` out of the index with `heavy`, and its install-size figure is the current 8.6 MB.
