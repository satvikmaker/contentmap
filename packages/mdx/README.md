# @contentmap/mdx

MDX for [contentmap](https://github.com/satvikmaker/contentmap), built on [@mdx-js/mdx](https://mdxjs.com).

Write JSX in your content, import components into it, export values from it — and keep contentmap's typed schema, per-document output and incremental cache.

## Install

```sh
npm i @contentmap/mdx
```

## Use

```ts
import { defineCollection, defineConfig } from 'contentmap'
import { mdx } from '@contentmap/mdx'
import { z } from 'zod'

const posts = defineCollection({
  directory: 'content/posts',
  include: '**/*.mdx',
  schema: z.object({ title: z.string(), content: z.string() }),
  transform: async (doc, ctx) => ({ ...doc, code: await ctx.mdx() }),
  // Compiled MDX is as big as the document, so keep it out of the index
  // with the body. `heavy` replaces the default list, hence `content` too.
  heavy: ['content', 'code']
})

export default defineConfig({ mdx: mdx(), collections: { posts } })
```

`code` is not one of the fields contentmap keeps out of the index by default (`content`, `html`, `mdx`, `body`, `raw`). Without `heavy`, every document's compiled code would ship in the index that every list of posts loads, instead of only with `posts.load()`.

Then render it with your framework's JSX runtime:

```tsx
import { run } from '@mdx-js/mdx'
import * as runtime from 'react/jsx-runtime'
import { posts } from 'contentmap/generated'

const post = await posts.load('hello-world')
const { default: Content } = await run(post.code, runtime)

// Anything the document exported is on the same object.
// Map your own components with <Content components={{ Callout }} />
```

## What `ctx.mdx()` returns

A **JavaScript function body**, not a component — because a build can only write data, and a component does not exist until a JSX runtime has evaluated it. The string goes into your document like any other field, and `run()` turns it into a component.

This is what every tool in this space does: contentlayer's `body.code`, velite's `s.mdx()` and `@content-collections/mdx` all produce the same function-body string. `run()` evaluates JavaScript, so it will not work under a CSP that forbids `eval`.

**contentmap's own runtime is unaffected** — it still contains no `eval`, no `Function` and no `Proxy`.

## Imports and images

An `import` from a package, `import { Chart } from 'my-charts'`, becomes an `import()` that runs when the page renders, and `run()` needs no `baseUrl` for it. An import of a file next to the document, `import { Note } from './note.js'`, fails the build: the compiled code would look for that file when the page renders, which is somewhere the content directory usually is not. Pass the component in with `<Content components={{ Note }} />`, import it from a package, or set `compat: 'mdx-bundler'`, which bundles imports at build time (see [Options](#options)).

`mdx({ assets: true })` copies the images and other files a document refers to, as the markdown renderers do: `![Cover](./cover.png)` gets the public URL of the copy, with its width and height. Without it a relative URL stays as written.

## What it costs

Measured from a packed tarball:

|                    | packages | install size |
| ------------------ | -------- | ------------ |
| `contentmap` + zod | 10       | 8.6 MB       |
| `@contentmap/mdx`  | 114      | 12 MB        |

The MDX toolchain is most of a unified pipeline, and there is no version of it that is small. That is exactly why it is a separate package: a project rendering `.md` never installs any of it, and contentmap's own figures do not move.

**None of that reaches your users.** The compiler runs at build time. `import { run } from '@mdx-js/mdx'` in client code tree-shakes to **0.2 KB minified and gzipped** — measured by bundling exactly that import — because `run` is a few lines around `AsyncFunction` and pulls none of the compiler with it.

## Options

```ts
mdx({
  remarkPlugins: [remarkGfm],
  rehypePlugins: [rehypeSlug],
  recmaPlugins: [],
  format: 'mdx', // read .md files as MDX too
  assets: true,
  development: process.env.NODE_ENV !== 'production',
  minify: true
})
```

Headings written as Markdown get an `id` from a plugin such as `rehype-slug`, or from your own heading component. One written as JSX, `<h2>Usage</h2>`, is given the id `ctx.toc()` has for it, since neither of those reaches it.

`development: true` adds source positions, so a runtime error points at the `.mdx` file rather than at generated code. It compiles to `jsxDEV`, which only the development runtime has, so render with that one while it is on:

```tsx
import * as runtime from 'react/jsx-runtime'
import * as devRuntime from 'react/jsx-dev-runtime'

const dev = process.env.NODE_ENV !== 'production'
const { default: Content } = await run(post.code, dev ? devRuntime : runtime)
```

`minify: true` runs the compiled output through esbuild. Nothing reads that JavaScript — it is written to disk and handed to a bundler — and unminified it is roughly 2.5× the size: migrating a 54-document site, one page came out 52,316 characters unminified against 20,693 from Velite, which has always minified. Turning it on brought the whole corpus from 7.69 MB to 3.30 MB with every rendered page identical.

**esbuild is an optional peer.** Install it alongside this package to use the option; leave the option off and nothing changes, including the figures above.

`compat: 'mdx-bundler'` makes the output render under mdx-bundler's `getMDXComponent(code)` as well as `run()`, so a site migrated from Contentlayer or Content Collections keeps its pages unchanged. A document that imports is bundled at build time: esbuild resolves the imports from the file's own directory, and React stays outside the bundle. That needs esbuild too. It bundles JavaScript and TypeScript imports only, not `.mdx`, image or CSS files, and takes no esbuild options, both of which mdx-bundler did. Under `run()`, a component that imports React itself needs it passed in: `run(code, { ...runtime, React })`. A top-level `await` (`export const data = await load()`) fails the build in this mode, because `getMDXComponent` runs the code synchronously and cannot wait for it; compute the value in the transform instead.

Options can also be passed per call — `ctx.mdx({ remarkPlugins: [...] })` — which overrides the configured ones for that document.

## Errors

A document that will not parse fails the build, naming the file and the line in it, frontmatter included:

```
✖ contentmap — 1 error in 1 document

  Transform (1)
  └─ broken.mdx
     Expected a closing tag for `<Unclosed>` (5:1-5:11)
```

## Just markdown?

Use [@contentmap/markdown](https://github.com/satvikmaker/contentmap/tree/main/packages/markdown) instead. It is far smaller, and `.md` files do not need a JSX pipeline.

## Links

- [contentmap documentation](https://github.com/satvikmaker/contentmap#readme)
- [Report an issue](https://github.com/satvikmaker/contentmap/issues)

MIT
