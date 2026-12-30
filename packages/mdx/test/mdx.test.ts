import { describe, expect, it } from 'vitest'
import { realpathSync } from 'node:fs'
import { sep } from 'node:path'
import { run } from '@mdx-js/mdx'
import { createTransformContext } from '../../contentmap/src/render/context.ts'
import { mdx } from '../src/index.ts'
import { fixtureTest } from '../../contentmap/test/helpers.ts'

/**
 * The three functions `run()` needs, and nothing else.
 *
 * Hand-rolled rather than React's: this package is framework-agnostic, and a
 * test that pulls React in would quietly stop proving that.
 */
const runtime = {
  Fragment: 'fragment',
  jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
  jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props })
}

const input = (body: string) => ({
  body,
  path: '/project/content/post.mdx',
  meta: {
    id: 'post',
    filePath: 'post.mdx',
    fileName: 'post.mdx',
    directory: '.',
    extension: '.mdx',
    path: 'post',
    slug: 'post',
    digest: 'x'
  }
})

describe('what is derived from a document', () => {
  /** A rehype-slug in miniature, so a test shows where an id came from. */
  const slug = () => (tree: any) => {
    for (const node of tree.children) {
      if (/^h\d$/.test(node.tagName ?? '')) node.properties = { id: `own-${node.tagName}` }
    }
  }
  const context = (body: string, options = {}, path = '/project/content/post.mdx') => {
    const compiler = mdx(options)
    return createTransformContext({
      ...input(body),
      path,
      renderer: { name: 'raw', toHtml: () => '<h2>from the renderer</h2>' },
      compileMdx: (given, callOptions) => compiler.compile(given, callOptions),
      mdxToHtml: given => compiler.toHtml!(given),
      logger: { info() {}, warn() {}, debug() {} }
    })
  }

  const PAGE = `import Note from 'note'
export const v = 2

{/* ## Not a heading */}

The **first** sentence, with 1 &lt; 2 and{' '}<Kbd>K</Kbd>.

## Version {v}

<Note title="a > b">
  Inside the *note*.

  ### Deep
</Note>

<Chart data={[1, 2]} />

Last <span id="x" aria-hidden="true">icon</span>words.
`

  it('reads what the page shows, not the source', async () => {
    // Read as Markdown, the excerpt of every page with an import began
    // "import Note from 'note' export const v = 2".
    const ctx = context(PAGE)
    expect(await ctx.plain()).toBe(
      'The first sentence, with 1 < 2 and K. Version Inside the note. Deep Last words.'
    )
    expect(await ctx.excerpt({ length: 20 })).toBe('The first sentence…')
    expect((await ctx.readingTime()).words).toBe(15)
  })

  it('gives the contents list the ids the page has', async () => {
    const ctx = context(PAGE, { rehypePlugins: [slug] })
    const [version] = await ctx.toc()
    expect(version).toMatchObject({ text: 'Version', id: 'own-h2', children: [{ id: 'deep' }] })
  })

  it('reads an attribute however it is written', async () => {
    // Only `id="…"` was read. The page had `id="setup"` for each of these,
    // and the contents list linked to one made from the text.
    const ctx = context(
      [
        "<h2 id={'setup'}>Getting set up</h2>",
        '<h2 id={`next`}>What next</h2>',
        '## Usage <span aria-hidden>#</span><i aria-hidden={true}>#</i>'
      ].join('\n\n'),
      { rehypePlugins: [slug] }
    )
    const toc = await ctx.toc()
    expect(toc.map(({ id, text }) => [id, text])).toEqual([
      ['setup', 'Getting set up'],
      ['next', 'What next'],
      ['own-h2', 'Usage']
    ])
  })

  it('gives a heading written as JSX the id the contents list has for it', async () => {
    // rehype-slug names the headings written as Markdown, and `components`
    // are not used for a literal `<h2>`, so nothing gave these an id. The
    // contents list linked to one all the same.
    const body = [
      '<h2 className="lede">Fish &amp; <em>chips</em></h2>',
      '<Tabs><h3>Usage</h3></Tabs>',
      '<h2 {...props}>Spread</h2>',
      '<h2></h2>',
      '<h2>Usage</h2>',
      '## Usage'
    ].join('\n\n')
    const ids = (code: string) => [...code.matchAll(/id: "([^"]*)"/g)].map(match => match[1])

    // As one that names Markdown headings does, here only by their text.
    const byText = () => (tree: any) => {
      for (const node of tree.children) {
        if (/^h\d$/.test(node.tagName ?? '')) node.properties = { id: 'usage' }
      }
    }
    const named = context(body, { rehypePlugins: [byText] })
    expect(ids(await named.mdx())).toEqual(['fish-chips', 'usage-1', 'usage-2', 'usage'])
    const toc = (await named.toc({ maxDepth: 6 })).flatMap(entry => [entry, ...entry.children])
    expect(toc.map(entry => entry.id)).toEqual([
      'fish-chips',
      'usage-1',
      'spread',
      'usage-2',
      'usage'
    ])

    // With no such plugin the page's own component names the Markdown one,
    // by the slug the contents list has.
    const bare = context(body)
    expect(ids(await bare.mdx())).toEqual(['fish-chips', 'usage-1', 'usage-2'])
    expect((await bare.toc()).at(-1)?.id).toBe('usage')
  })

  it('compiles once for the code and everything derived', async () => {
    let runs = 0
    const count = () => () => void runs++
    const ctx = context('## A\n\ntext', { rehypePlugins: [count] })
    await Promise.all([ctx.mdx(), ctx.toc(), ctx.excerpt(), ctx.plain()])
    expect(runs).toBe(1)
  })

  it('cuts at a marker, and falls back for what does not compile', async () => {
    const marked = context("import a from 'a'\n\nBefore.\n\n{/* more */}\n\nAfter.")
    expect(await marked.excerpt({ separator: '{/* more */}' })).toBe('Before.')

    // ctx.mdx() is what reports it. A page nobody compiles still builds.
    const broken = context('<Unclosed>')
    expect((await broken.toc())[0]?.text).toBe('from the renderer')
    await expect(broken.mdx()).rejects.toThrow('Expected a closing tag')
  })

  it('reads a .md file as MDX when asked to', async () => {
    // By its extension it is Markdown, where `<Note>` is raw HTML, and the
    // compiler drops that: the components were gone and nothing said so.
    const body = '## A\n\n<Note>kept</Note>'
    const path = '/project/content/post.md'
    expect(await context(body, {}, path).mdx()).not.toContain('Note')
    const ctx = context(body, { format: 'mdx' }, path)
    expect(await ctx.mdx()).toContain('Note')
    expect((await ctx.toc())[0]?.text).toBe('A')
  })

  it('leaves a Markdown file to the renderer', async () => {
    const ctx = context('## A', {}, '/project/content/post.md')
    expect((await ctx.toc())[0]?.text).toBe('from the renderer')
  })
})

describe('assets', () => {
  const host = {
    asked: [] as string[],
    addWatchFile() {},
    async resolveAsset(url: string) {
      host.asked.push(url)
      return url.startsWith('./')
        ? { src: `/_content/${url.slice(2)}`, width: 4, height: 2 }
        : undefined
    }
  }
  const BODY = `![cover](./a.png)

<img src="./b.png" width="10" />

<video poster="./c.png">
  <source src="./d.mp4" />
</video>

[pdf](./e.pdf), [page](/about), <Figure src="./f.png" /> and <img src={'./g.png'} />
`

  it('points HTML elements at the copies, and leaves components alone', async () => {
    host.asked = []
    const code = await mdx({ assets: true }).compile(input(BODY), undefined, host)

    expect(host.asked.sort()).toEqual([
      './a.png',
      './b.png',
      './c.png',
      './d.mp4',
      './e.pdf',
      '/about'
    ])
    expect(code).toMatch(/src: "\/_content\/a\.png",\s+alt: "cover",\s+width: "4",\s+height: "2"/)
    // An image given a size of its own keeps it.
    expect(code).toMatch(/src: "\/_content\/b\.png",\s+width: "10"\s*\}/)
    expect(code).toContain('poster: "/_content/c.png"')
    expect(code).toContain('href: "/_content/e.pdf"')
    expect(code).toContain('src: "./f.png"')
    expect(code).toContain("src: './g.png'")
  })

  it('points every candidate of a srcset at its copy', async () => {
    // Only `src` and its like were read, so a `<picture>` kept asking for
    // `./wide.webp` next to the page, and showed nothing where the browser
    // picked it. ctx.markdown() has always copied these.
    host.asked = []
    const code = await mdx({ assets: true }).compile(
      input(`<picture>
  <source srcSet="./wide.webp 2x, ./slim.webp" media="(min-width: 40em)" />
  <img src="./a.png" srcset="/logo.png 1x,./b.png 2x, https://cdn.test/w_400,h_300/c.png 3x" />
</picture>
`),
      undefined,
      host
    )
    expect(code).toContain('srcSet: "/_content/wide.webp 2x, /_content/slim.webp"')
    expect(code).toContain(
      '"/logo.png 1x, /_content/b.png 2x, https://cdn.test/w_400,h_300/c.png 3x"'
    )
  })

  it('reads the attributes a lazy loader, an <object> and an old SVG use', async () => {
    host.asked = []
    await mdx({ assets: true }).compile(
      input(`<img data-src="./a.png" data-srcset="./b.png 2x" />
<object data="./c.pdf"></object>
<svg><image xlinkHref="./d.png" /><image xlink:href="./e.png" /></svg>
<p data="./no.png">x</p>
`),
      undefined,
      host
    )
    expect(host.asked).toEqual(['./a.png', './b.png', './c.pdf', './d.png', './e.png'])
  })

  it('copies nothing unless asked to, or for the text alone', async () => {
    host.asked = []
    expect(await mdx().compile(input(BODY), undefined, host)).toContain('src: "./a.png"')
    await mdx({ assets: true }).toHtml!(input(BODY))
    expect(host.asked).toEqual([])
  })
})

describe('mdx compiler', () => {
  it('emits a function body, not a program', async () => {
    // A build can write data, and a component does not exist until a JSX
    // runtime has evaluated it. `program` output would carry bare `import`
    // statements that no data module can hold.
    const code = await mdx().compile(input('# Hello'))

    expect(code).toContain('return')
    expect(code).not.toMatch(/^import .* from/m)
  })

  it('round-trips through run() into a component', async () => {
    const code = await mdx().compile(input('# Hello'))

    const mod = await run(code, { ...(runtime as never), baseUrl: import.meta.url })

    expect(typeof mod.default).toBe('function')
  })

  it('keeps named exports and expressions', async () => {
    // These are the two things MDX has that markdown does not; losing either
    // makes the compiler pointless.
    const code = await mdx().compile(input('export const answer = 42\n\n# Value {answer}'))

    const mod = (await run(code, { ...(runtime as never), baseUrl: import.meta.url })) as {
      answer: number
    }

    expect(mod.answer).toBe(42)
  })

  it('accepts remark plugins', async () => {
    const seen: string[] = []
    const plugin = () => (tree: unknown) => {
      seen.push(typeof tree)
    }

    await mdx({ remarkPlugins: [plugin] }).compile(input('# Hello'))

    expect(seen).toEqual(['object'])
  })

  it('lets a call override the configured options', async () => {
    // Mirrors `ctx.markdown(options)`: a caller asking for different output
    // should get it rather than whatever the config settled on.
    const configured: string[] = []
    const perCall: string[] = []
    const spy = (into: string[]) => () => () => void into.push('ran')

    const compiler = mdx({ remarkPlugins: [spy(configured)] })
    await compiler.compile(input('# A'))
    await compiler.compile(input('# B'), { remarkPlugins: [spy(perCall)] })

    expect(configured).toHaveLength(1)
    expect(perCall).toHaveLength(1)
  })

  it('rejects a syntax error with a position', async () => {
    // An unclosed tag is the commonest MDX mistake. MDX puts the file on the
    // error object rather than in the message; what the message must carry is
    // where in the document to look. contentmap supplies the filename around
    // it — asserted in the integration test below.
    await expect(mdx().compile(input('<Broken>'))).rejects.toThrow(/closing tag.*\(\d+:\d+/)
  })

  it('compiles a document whose path has spaces', async () => {
    // This once built a baseUrl from the path, where an unescaped space made
    // an invalid URL. No base URL is built now; the path still has to work.
    await expect(
      mdx().compile({ ...input('# Hello'), path: '/project/my content/post.mdx' })
    ).resolves.toContain('return')
  })
})

describe('output carries nothing from the build machine', () => {
  // The compiled body is data that ships: written to disk, bundled, served.
  // A baked baseUrl put `file:///<the build machine's path>` into every
  // document that imported anything, and resolved relative imports against a
  // directory that does not exist where the page renders.
  // `file:///` alone is the fixed base every document is compiled with; a
  // path after it (`file:///Users/...`, `file:///C:/...`) is a leak.
  const leaks = (code: string, dir: string) =>
    /file:\/\/\/[A-Za-z]/.test(code) || code.includes(dir)

  fixtureTest('for a document that imports a package', async ({ fixture }) => {
    const source = "import { sep } from 'node:path'\n\n# Separator {sep}"
    const path = await fixture.write('content/post.mdx', source)
    const code = await mdx().compile({ ...input(source), path })
    expect(leaks(code, fixture.dir)).toBe(false)
    // ...and the import still resolves at render time.
    const mod = await run(code, { ...(runtime as never), baseUrl: import.meta.url })
    expect(JSON.stringify((mod.default as (props: object) => unknown)({}))).toContain(
      JSON.stringify(sep)
    )
  })

  fixtureTest('renders a package import without a baseUrl, as 1.2.1 did', async ({ fixture }) => {
    // 1.2.1 compiled the build machine's path in as the base, so `run()`
    // needed none. Compiling with no base at all made every caller that
    // rendered a package import without one throw "Unexpected missing
    // `options.baseUrl`". The fixed base keeps that working and names no
    // machine.
    const source = "import { sep } from 'node:path'\n\n# Separator {sep}"
    const path = await fixture.write('content/post.mdx', source)
    const code = await mdx().compile({ ...input(source), path })
    expect(leaks(code, fixture.dir)).toBe(false)

    const mod = await run(code, runtime as never)
    expect(JSON.stringify((mod.default as (props: object) => unknown)({}))).toContain(
      JSON.stringify(sep)
    )
  })

  fixtureTest('for a bundled import under compat', async ({ fixture }) => {
    const source = "import { Note } from './note.js'\n\n<Note />"
    const path = await fixture.write('content/post.mdx', source)
    await fixture.write('content/note.js', 'export const Note = () => null\n')
    for (const minify of [false, true]) {
      const code = await mdx({ compat: 'mdx-bundler', minify }).compile({ ...input(source), path })
      expect(leaks(code, fixture.dir)).toBe(false)
    }
  })

  fixtureTest(
    'refuses a relative import it cannot resolve where it renders',
    async ({ fixture }) => {
      const source = "import { Note } from './note.js'\n\n<Note />"
      const path = await fixture.write('content/post.mdx', source)
      const failure = mdx()
        .compile({ ...input(source), path })
        .catch((error: Error & { hint?: string }) => error)
      const error = (await failure) as Error & { hint?: string }
      expect(error).toBeInstanceOf(Error)
      expect(error.message).toContain('./note.js')
      // Says what to do instead, including the mode that does support it.
      expect(error.hint).toContain('components')
      expect(error.hint).toContain("compat: 'mdx-bundler'")
    }
  )

  it('names the line of the relative import, not of the first import above it', async () => {
    // Consecutive import lines are one ESM node in MDX, and the node's line is
    // where the first of them starts. Reported from the node, every import in
    // the block was "line 1".
    const source = "import { sep } from 'node:path'\nimport { Note } from './note.js'\n\n<Note />"
    await expect(mdx().compile(input(source))).rejects.toThrow(/"\.\/note\.js" \(line 2\)/)
  })
})

describe('development', () => {
  // `development: true` compiles to `jsxDEV`, which only the dev runtime has.
  // The README showed react/jsx-runtime, which throws on the first element.
  const devRuntime = {
    Fragment: 'fragment',
    jsxDEV: (type: unknown, props: Record<string, unknown>) => ({ type, props })
  }

  it('renders with the dev runtime', async () => {
    const code = await mdx({ development: true }).compile(input('# Hello'))
    const mod = await run(code, { ...(devRuntime as never), baseUrl: import.meta.url })
    expect(JSON.stringify((mod.default as (props: object) => unknown)({}))).toContain('Hello')
  })

  it('does not with the production runtime, which is why the README says so', async () => {
    const code = await mdx({ development: true }).compile(input('# Hello'))
    const mod = await run(code, { ...(runtime as never), baseUrl: import.meta.url })
    expect(() => (mod.default as (props: object) => unknown)({})).toThrow()
  })
})

describe("compat: 'mdx-bundler'", () => {
  /**
   * How contentlayer and content-collections pages evaluate `body.code`:
   * mdx-bundler's `getMDXComponent` passes React, ReactDOM and the JSX runtime
   * as named parameters, rather than the runtime as the first argument.
   */
  const bundler = (code: string): { default: (props: object) => unknown } =>
    new Function('React', 'ReactDOM', '_jsx_runtime', code)({}, {}, runtime)

  const render = async (code: string): Promise<string> => {
    const mod = await run(code, { ...(runtime as never), baseUrl: import.meta.url })
    return JSON.stringify((mod.default as (props: object) => unknown)({}))
  }

  it('renders the same under run() and under getMDXComponent', async () => {
    const code = await mdx({ compat: 'mdx-bundler' }).compile(input('# Hello *there*'))

    const viaBundler = JSON.stringify(bundler(code).default({}))
    expect(viaBundler).toBe(await render(code))
    expect(viaBundler).toContain('there')
  })

  it('is needed: plain output breaks under getMDXComponent', async () => {
    // The first argument there is React, which has no `jsx`. This is what a
    // migrated contentlayer page would hit on its first render.
    const code = await mdx().compile(input('# Hello'))
    expect(() => bundler(code).default({})).toThrow()
  })

  it('leaves a code sample that mentions arguments[0] alone', async () => {
    // Why the body is wrapped rather than having its `arguments[0]` rewritten.
    const code = await mdx({ compat: 'mdx-bundler' }).compile(input('Use `arguments[0]` here'))
    expect(JSON.stringify(bundler(code).default({}))).toContain('arguments[0]')
    expect(await render(code)).toContain('arguments[0]')
  })

  it('refuses a top-level await, which a synchronous getMDXComponent cannot wait for', async () => {
    // The wrapper is a plain function, so the build passed and every
    // renderer, run() included, threw a SyntaxError on the page.
    const source = '# Hi\n\nexport const answer = await Promise.resolve(42)'
    await expect(mdx({ compat: 'mdx-bundler' }).compile(input(source))).rejects.toThrow(
      /Top-level await \(line 3\)/
    )
    // An await inside a function is fine, and the default mode keeps
    // supporting the top-level one through run().
    const inside = 'export const later = async () => await Promise.resolve(42)\n\n# Hi'
    await expect(mdx({ compat: 'mdx-bundler' }).compile(input(inside))).resolves.toContain('later')
    const mod = await run(await mdx().compile(input(source)), runtime as never)
    expect(mod.answer).toBe(42)
  })

  it('keeps named exports under both', async () => {
    const code = await mdx({ compat: 'mdx-bundler' }).compile(input('export const answer = 42'))
    expect((bundler(code) as unknown as { answer: number }).answer).toBe(42)
    const mod = (await run(code, { ...(runtime as never), baseUrl: import.meta.url })) as {
      answer: number
    }
    expect(mod.answer).toBe(42)
  })
})

describe("compat: 'mdx-bundler' with imports", () => {
  /**
   * A migrated Contentlayer page imports its own components into the MDX, and
   * mdx-bundler bundled them at build time. The function body `run()` takes
   * turns an import into `await import()`, which a synchronous
   * `getMDXComponent` cannot wait for, and which a non-async wrapper cannot
   * even parse — every renderer threw a SyntaxError on such a page.
   */
  const SOURCE = [
    "import { Note } from './note.jsx'",
    '',
    'export const answer = 42',
    '',
    '# Hello',
    '',
    '<Note>hi</Note>',
    ''
  ].join('\n')

  // JSX, so the component itself needs the runtime the page is rendered with.
  const NOTE = 'export const Note = ({ children }) => <aside className="note">{children}</aside>\n'

  const viaBundler = (code: string) =>
    new Function('React', 'ReactDOM', '_jsx_runtime', code)({}, {}, runtime) as {
      default: (props: object) => unknown
      answer?: number
    }

  const viaRun = async (code: string) =>
    (await run(code, { ...(runtime as never), baseUrl: import.meta.url })) as {
      default: (props: object) => unknown
      answer?: number
    }

  /** Call component types, as a renderer would, so the imported one runs too. */
  const expand = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(expand)
    if (node === null || typeof node !== 'object' || !('type' in node)) return node
    const { type, props } = node as { type: unknown; props: Record<string, unknown> }
    if (typeof type === 'function') return expand(type(props))
    return { type, props: { ...props, children: expand(props.children) } }
  }

  fixtureTest('watches what it bundles, broken or not', async ({ fixture }) => {
    // The component is part of the page, and nothing knew it: editing it under
    // `contentmap dev` left the page as it was until the page was saved too.
    const source =
      "import { Note } from './note.jsx'\nimport pkg from 'pkg'\n\n<Note>{pkg}</Note>\n"
    const path = await fixture.write('content/post.mdx', source)
    const note = await fixture.write('content/note.jsx', `import './deep.js'\n${NOTE}`)
    const deep = await fixture.write('content/deep.js', 'export const x = 1\n')
    await fixture.write('node_modules/pkg/index.js', "module.exports = 'p'\n")
    const compile = async () => {
      const watched: string[] = []
      const host = {
        addWatchFile: (file: string) => void watched.push(file),
        resolveAsset: async () => undefined
      }
      const failed = await Promise.resolve(
        mdx({ compat: 'mdx-bundler' }).compile({ ...input(source), path }, undefined, host)
      ).then(
        () => false,
        () => true
      )
      return { failed, watched: watched.map(file => realpathSync(file)).sort() }
    }
    // Not the package: the lockfile says when that one changed.
    const both = [note, deep].map(file => realpathSync(file)).sort()

    expect(await compile()).toEqual({ failed: false, watched: both })
    await fixture.write('content/deep.js', 'export const x = {\n')
    expect(await compile()).toEqual({ failed: true, watched: both })
  })

  for (const minify of [false, true]) {
    fixtureTest(
      `renders under run() and under getMDXComponent${minify ? ', minified' : ''}`,
      async ({ fixture }) => {
        const path = await fixture.write('content/post.mdx', SOURCE)
        await fixture.write('content/note.jsx', NOTE)

        const code = await mdx({ compat: 'mdx-bundler', minify }).compile({
          ...input(SOURCE),
          path
        })

        const bundled = JSON.stringify(expand(viaBundler(code).default({})))
        const ran = JSON.stringify(expand((await viaRun(code)).default({})))
        expect(bundled).toBe(ran)
        // The imported component rendered, with the runtime it was handed.
        expect(bundled).toContain('"className":"note"')
        expect(bundled).toContain('hi')
        // Exports survive the bundle under both conventions.
        expect(viaBundler(code).answer).toBe(42)
        expect((await viaRun(code)).answer).toBe(42)
      }
    )
  }

  fixtureTest('reports an import it cannot bundle on its line in the file', async ({ fixture }) => {
    // esbuild sees the module MDX compiled, not the file, so this import on
    // line 6, under a frontmatter, was reported as `post.mdx:2:19`.
    const file = [
      '---',
      'title: Hi',
      '---',
      '',
      "import { Note } from './note.jsx'",
      "import { Gone } from './gone.jsx'",
      '',
      '<Note><Gone /></Note>',
      ''
    ].join('\n')
    const path = await fixture.write('content/post.mdx', file)
    await fixture.write('content/note.jsx', NOTE)
    const body = file.slice(file.indexOf('import')).trim()

    const error = (await mdx({ compat: 'mdx-bundler' })
      .compile({ ...input(body), path })
      .catch((caught: Error) => caught)) as Error
    expect(error.message).toBe('Could not resolve "./gone.jsx" (line 6)')
  })

  fixtureTest('reports an error inside an imported file where it is', async ({ fixture }) => {
    const path = await fixture.write('content/post.mdx', SOURCE)
    await fixture.write('content/note.jsx', 'export const Note = () => <aside>\n')

    const error = (await mdx({ compat: 'mdx-bundler' })
      .compile({ ...input(SOURCE), path })
      .catch((caught: Error) => caught)) as Error
    expect(error.message).toMatch(/^note\.jsx:2:0: Unexpected end of file/)
  })
})

describe('minify', () => {
  const SOURCE = [
    '# Title',
    '',
    'A paragraph with **bold** text and a [link](https://example.com).',
    '',
    'export const meta = { a: 1 }',
    '',
    '- one',
    '- two',
    ''
  ].join('\n')

  const render = async (code: string): Promise<string> => {
    const mod = await run(code, { ...(runtime as never), baseUrl: import.meta.url })
    return JSON.stringify((mod.default as (props: object) => unknown)({}))
  }

  it('produces smaller output that evaluates identically', async () => {
    // The compiler emits readable JavaScript that nothing reads. velite has
    // always minified, and a migrated 54-document site wrote 2.5× more here
    // than it did there.
    const plain = await mdx().compile(input(SOURCE))
    const small = await mdx({ minify: true }).compile(input(SOURCE))

    expect(small.length).toBeLessThan(plain.length)
    expect(await render(small)).toBe(await render(plain))
  })

  it('keeps the exports the document declares', async () => {
    const code = await mdx({ minify: true }).compile(input(SOURCE))
    const mod = await run(code, { ...(runtime as never), baseUrl: import.meta.url })
    expect(mod.meta).toEqual({ a: 1 })
  })

  it('composes with mdx-bundler compat, which is the migration path', async () => {
    // Minifying after the wrapper means the wrapper is minified too, and the
    // free `_jsx_runtime` it tests for must survive that.
    const code = await mdx({ minify: true, compat: 'mdx-bundler' }).compile(input(SOURCE))
    const viaBundler = new Function('React', 'ReactDOM', '_jsx_runtime', code)({}, {}, runtime) as {
      default: (props: object) => unknown
    }

    expect(JSON.stringify(viaBundler.default({}))).toBe(await render(code))
  })

  it('minifies a document that imports, which makes the body async', async () => {
    // `await import()` at the top level is only legal in a module, and a
    // module may not `return` — so esbuild refused every such document.
    const source = "import { sep } from 'node:path'\n\n# Separator {sep}"
    const code = await mdx({ minify: true }).compile(input(source))
    expect(await render(code)).toBe(await render(await mdx().compile(input(source))))
    expect(await render(code)).toContain(JSON.stringify(sep))
  })

  it('makes a document in any script smaller, not larger', async () => {
    // esbuild writes `\u0416` for `Ж` unless told otherwise: six bytes for
    // two. A Russian page came out 1.7× the size of the unminified one.
    const source = '# Заголовок\n\nБыстрая коричневая лиса прыгает.\n\n日本語の本文です。\n'.repeat(
      20
    )
    const plain = await mdx().compile(input(source))
    const small = await mdx({ minify: true }).compile(input(source))

    expect(Buffer.byteLength(small)).toBeLessThan(Buffer.byteLength(plain))
    expect(small).toContain('Быстрая коричневая лиса')
    expect(await render(small)).toBe(await render(plain))
  })

  it('is off unless asked for', async () => {
    const code = await mdx().compile(input(SOURCE))
    expect(code).toContain('function _createMdxContent')
  })
})
