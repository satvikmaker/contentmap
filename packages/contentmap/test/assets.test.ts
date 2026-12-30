import { describe, expect, it, vi } from 'vitest'
import type { FSWatcher } from 'chokidar'
import { EventEmitter } from 'node:events'
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBuilder } from '../src/builder.ts'
import { expandTemplate, isRelativeUrl, rewriteHtml, splitUrl } from '../src/assets/index.ts'
import { fixtureTest } from './helpers.ts'

const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href
const MARKDOWN_SRC = pathToFileURL(resolve(import.meta.dirname, '../../markdown/src/index.ts')).href
const IMAGE_SRC = pathToFileURL(resolve(import.meta.dirname, '../../image/src/index.ts')).href

// A real 1x1 PNG, so image-size has something valid to measure.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)
// A 2x1 GIF, distinguishable from the PNG.
const GIF = Buffer.from('R0lGODlhAgABAIAAAP///wAAACH5BAAAAAAALAAAAAACAAEAAAICRAEAOw==', 'base64')

describe('url classification', () => {
  it('treats document-relative paths as ours', () => {
    expect(isRelativeUrl('img.png')).toBe(true)
    expect(isRelativeUrl('./a/img.png')).toBe(true)
    expect(isRelativeUrl('../img.png')).toBe(true)
  })

  it('leaves everything the author addressed elsewhere alone', () => {
    for (const url of [
      'https://x.com/a.png',
      '//cdn.x/a.png',
      '/rooted.png',
      '#anchor',
      '?query',
      'mailto:a@b.c',
      'data:image/png;base64,AAA'
    ]) {
      expect(isRelativeUrl(url), url).toBe(false)
    }
  })

  it('splits query and hash off, keeping them for the rewritten url', () => {
    expect(splitUrl('a.png?v=2#x')).toEqual({ path: 'a.png', suffix: '?v=2#x' })
    expect(splitUrl('a.png')).toEqual({ path: 'a.png', suffix: '' })
  })
})

describe('naming', () => {
  it('expands name, hash and ext with optional lengths', () => {
    expect(expandTemplate('[name]-[hash:8].[ext]', '/a/hero.PNG', 'abcdef1234567890')).toBe(
      'hero-abcdef12.png'
    )
    expect(expandTemplate('[hash].[ext]', '/a/x.jpg', 'ff00')).toBe('ff00.jpg')
  })

  it('sanitises names that would be unsafe in a url or on disk', () => {
    expect(expandTemplate('[name].[ext]', '/a/my photo (1).png', 'abc')).toBe('my-photo-1.png')
  })
})

describe('html rewriting', () => {
  const handlers = {
    resolve: async (url: string) =>
      isRelativeUrl(url) && (url.endsWith('.png') || url.endsWith('.mp4'))
        ? {
            src: `/out/${url.replace(/\W/g, '_')}`,
            sourcePath: `/src/${url}`,
            ...(url.endsWith('.png') ? { width: 10, height: 20 } : {})
          }
        : undefined
  }

  it('rewrites each url attribute independently', async () => {
    // Velite writes the matched url into EVERY url-bearing attribute of the
    // element, so the poster is replaced by the video source and destroyed.
    const { html } = await rewriteHtml('<video poster="a.png" src="b.mp4"></video>', handlers)
    expect(html).toContain('poster="/out/a_png"')
    expect(html).toContain('src="/out/b_mp4"')
  })

  it('adds intrinsic dimensions to body images', async () => {
    const { html } = await rewriteHtml('<img src="a.png" alt="x">', handlers)
    expect(html).toContain('width="10"')
    expect(html).toContain('height="20"')
  })

  it('never overrides dimensions the author set', async () => {
    const { html } = await rewriteHtml('<img src="a.png" width="5">', handlers)
    expect(html).not.toContain('width="10"')
  })

  it('rewrites each srcset candidate, preserving descriptors', async () => {
    const { html } = await rewriteHtml('<img srcset="a.png 1x, b.mp4 2x">', handlers)
    expect(html).toContain('/out/a_png 1x')
    expect(html).toContain('/out/b_mp4 2x')
  })

  it('reads the attributes a lazy loader, an <object> and an old SVG use', async () => {
    const { html } = await rewriteHtml(
      '<img data-srcset="a.png 1x"><link imagesrcset="a.png 2x"><object data="a.png"></object>' +
        '<svg><image xlink:href="a.png" /></svg><p data="a.png"></p>',
      handlers
    )
    expect(html).toBe(
      '<img data-srcset="/out/a_png 1x"><link imagesrcset="/out/a_png 2x">' +
        '<object data="/out/a_png"></object><svg><image xlink:href="/out/a_png" /></svg>' +
        '<p data="a.png"></p>'
    )
  })

  it('leaves unresolvable urls untouched', async () => {
    const input = '<a href="./other.md">doc</a><img src="https://x/a.png">'
    const { html } = await rewriteHtml(input, handlers)
    expect(html).toBe(input)
  })

  it('leaves tags in comments, scripts and textareas alone', async () => {
    for (const html of [
      '<!-- <img src="a.png"> -->',
      '<script>const s = \'<img src="a.png">\'</script>',
      '<style>/* <img src="a.png"> */</style>',
      '<textarea><img src="a.png"></textarea>'
    ]) {
      const result = await rewriteHtml(html, handlers)
      expect(result).toEqual({ html, referenced: [] })
    }
    // What follows them is still rewritten, and so are their own attributes.
    const { html } = await rewriteHtml(
      '<script src="b.mp4">"<!--"</script><!-- x --><img src="a.png">',
      handlers
    )
    expect(html).toBe(
      '<script src="/out/b_mp4">"<!--"</script><!-- x --><img src="/out/a_png" width="10" height="20">'
    )
  })

  it('decodes entities in a url, in decimal, hex or by name', async () => {
    const seen: string[] = []
    const spy = { resolve: async (url: string) => void seen.push(url) }
    await rewriteHtml(
      '<img src="a&#x26;b.png"><img src="a&#38;b.png"><img src="a&amp;lt;.png"><img srcset="caf&eacute;.png 1x">',
      { resolve: async url => (await spy.resolve(url), undefined) }
    )
    expect(seen).toEqual(['a&b.png', 'a&b.png', 'a&lt;.png', 'caf\u00e9.png'])
  })

  it('keeps the commas of a data uri or a cdn path in a srcset', async () => {
    const cdn = 'https://cdn.x/w_400,h_300/c.png'
    const { html, referenced } = await rewriteHtml(
      `<img srcset="data:image/png;base64,AAAA 1x, ${cdn}?a=1&amp;b=2 2x, a.png 3x">`,
      handlers
    )
    expect(html).toBe(
      `<img srcset="data:image/png;base64,AAAA 1x, ${cdn}?a=1&amp;b=2 2x, /out/a_png 3x">`
    )
    expect(referenced).toEqual(['/src/a.png'])
    expect((await rewriteHtml('<img srcset="a.png,b.mp4 2x">', handlers)).html).toBe(
      '<img srcset="/out/a_png, /out/b_mp4 2x">'
    )
  })

  it('reports every source path it referenced', async () => {
    const { referenced } = await rewriteHtml('<img src="a.png"><video src="b.mp4">', handlers)
    expect(referenced).toEqual(['/src/a.png', '/src/b.mp4'])
  })
})

// ── the M4 gate ──────────────────────────────────────────────────────────────
const config = (extra: string, withImages = true): string =>
  `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}\n` +
  `import { markdown } from ${JSON.stringify(MARKDOWN_SRC)}\n` +
  (withImages ? `import { image } from ${JSON.stringify(IMAGE_SRC)}\n` : '') +
  `import { z } from 'zod'\n\n${extra}\n`

const COLLECTION = (transform: string) => `
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), cover: z.string().optional() }),
  transform: ${transform}
})`

describe('asset pipeline', () => {
  fixtureTest('copies content-addressed and rewrites the body', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(
        COLLECTION('async (doc, ctx) => ({ title: doc.title, html: await ctx.markdown() })') +
          `\nexport default defineConfig({ collections: { posts }, renderer: markdown(), images: image() })`
      )
    )
    await fixture.writeBytes('content/hero.png', PNG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\n\n![hero](hero.png)')

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)

    const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    // emitted output is JS, so quotes inside the html string are escaped
    expect(doc).toMatch(/\/_content\/hero-[0-9a-f]{8}\.png/)
    // Intrinsic dimensions for a body image — velite issue #98, open since 2024.
    expect(doc).toContain('width=\\"1\\"')
    expect(doc).toContain('height=\\"1\\"')

    const emitted = await readFile(
      join(fixture.dir, 'public/_content', /hero-[0-9a-f]{8}\.png/.exec(doc)![0]),
      null
    )
    expect(emitted.equals(PNG)).toBe(true)
  })

  fixtureTest('a missing file is named as the author wrote it', async ({ fixture }) => {
    // It was the file system's own error, with a path only this machine has:
    // "ENOENT: no such file or directory, open '/home/…'", or `stat`, by chance.
    await fixture.write(
      'contentmap.config.ts',
      config(
        `const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ from: z.string() }),
  transform: async ({ from }, ctx) => ({
    from,
    use: from === 'body' ? await ctx.markdown() : from === 'image' ? await ctx.image('../img/a.png') : await ctx.asset('../img/a.png')
  })
})
export default defineConfig({ collections: { posts }, renderer: markdown(), images: image() })`
      )
    )
    for (const from of ['asset', 'body', 'image']) {
      await fixture.write(`content/${from}.md`, `---\nfrom: ${from}\n---\n\n![a](../img/a.png)`)
    }
    const { diagnostics } = await createBuilder({ root: fixture.dir }).build()
    expect(diagnostics.map(d => [d.documentId, d.message, d.hint]).sort()).toEqual([
      [
        'asset',
        'Asset not found relative to this document: ../img/a.png',
        'There is no file at img/a.png.'
      ],
      [
        'body',
        'Image not found relative to this document: ../img/a.png',
        'There is no file at img/a.png.'
      ],
      [
        'image',
        'Image not found relative to this document: ../img/a.png',
        'There is no file at img/a.png.'
      ]
    ])
  })

  fixtureTest('adding a missing file mends the documents that wanted it', async ({ fixture }) => {
    // Nothing recorded that they had asked for it. A page that failed on an
    // image outside the content was not built again when the image was added,
    // and one that caught the error kept its fallback.
    await fixture.write(
      'contentmap.config.ts',
      config(
        COLLECTION(`async (doc, ctx) => ({
  title: doc.title,
  cover: doc.title === 'Caught' ? await ctx.asset(doc.cover).catch(() => 'none') : await ctx.asset(doc.cover)
})`) + `\nexport default defineConfig({ collections: { posts } })`,
        false
      )
    )
    await fixture.write('content/a.md', '---\ntitle: Caught\ncover: ../shared/logo.png\n---\n')
    await fixture.write('content/b.md', '---\ntitle: Failed\ncover: ../shared/logo.png\n---\n')
    const builder = createBuilder({ root: fixture.dir })
    const watcher = Object.assign(new EventEmitter(), { add: () => {}, unwatch: () => {} })
    try {
      expect((await builder.build()).errors).toBe(1)
      expect(builder.documentsOf('posts').map(d => d['cover'])).toEqual(['none'])
      expect((await builder.build()).cacheHits).toBe(1)

      const handle = await builder.watch({ watcher: watcher as unknown as FSWatcher, debounce: 1 })
      const logo = join(fixture.dir, 'shared/logo.png')
      expect(handle.classify(logo)).toBeDefined()

      await fixture.writeBytes('shared/logo.png', PNG)
      watcher.emit('all', 'add', logo)
      await vi.waitFor(() =>
        expect(builder.documentsOf('posts').map(d => d['cover'])).toEqual([
          expect.stringMatching(/logo-\w{8}\.png$/),
          expect.stringMatching(/logo-\w{8}\.png$/)
        ])
      )
    } finally {
      await builder.close()
    }
  })

  fixtureTest('a markdown-to-markdown link never breaks the build', async ({ fixture }) => {
    // Velite feeds any relative href to the asset pipeline, so this is
    // readFile -> ENOENT -> fatal, and the whole record is dropped.
    await fixture.write(
      'contentmap.config.ts',
      config(
        COLLECTION('async (doc, ctx) => ({ title: doc.title, html: await ctx.markdown() })') +
          `\nexport default defineConfig({ collections: { posts }, renderer: markdown(), images: image() })`
      )
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\n\n[see](./other.md) and [up](../x.md)')
    await fixture.write('content/other.md', '---\ntitle: Other\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    expect(result.documents).toBe(2)
    const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(doc).toContain('./other.md')
  })

  fixtureTest('ctx.image() measures and produces a placeholder', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(
        COLLECTION(
          'async (doc, ctx) => ({ title: doc.title, cover: await ctx.image(doc.cover ?? "hero.png") })'
        ) +
          `\nexport default defineConfig({ collections: { posts }, renderer: markdown(), images: image() })`
      )
    )
    await fixture.writeBytes('content/hero.png', PNG)
    await fixture.write('content/a.md', '---\ntitle: A\ncover: hero.png\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(doc).toContain('width: 1')
    expect(doc).toContain('format: "png"')
    // sharp is optional; when present we also get a thumbhash data URI.
    expect(doc).toMatch(/placeholder: "data:image\/png;base64,|aspectRatio/)
  })

  fixtureTest('makes a placeholder only for ctx.image()', async ({ fixture }) => {
    // An image in a body is given its size and nothing more, yet each one was
    // decoded for a placeholder that was then thrown away.
    await fixture.write(
      'contentmap.config.ts',
      config(
        COLLECTION(
          'async (doc, ctx) => ({ title: doc.title, html: await ctx.markdown(), cover: await ctx.image("other.gif") })'
        ) +
          `\nconst counting = { name: 'counting', measure: () => ({ width: 4, height: 2, format: 'x' }), placeholder: (_, path) => { (globalThis.__placeholders ??= []).push(path.split('/').at(-1).split('\\\\').at(-1)); return undefined } }
export default defineConfig({ collections: { posts }, renderer: markdown(), images: counting })`
      )
    )
    await fixture.writeBytes('content/hero.png', PNG)
    await fixture.writeBytes('content/other.gif', GIF)
    await fixture.write('content/a.md', '---\ntitle: A\n---\n![h](hero.png)')

    const global = globalThis as { __placeholders?: string[] }
    delete global.__placeholders
    const result = await createBuilder({ root: fixture.dir }).build()

    expect(result.errors).toBe(0)
    expect(global.__placeholders).toEqual(['other.gif'])
    expect(await fixture.read('.contentmap/posts/a.js')).toContain('width=\\"4\\" height=\\"2\\"')
  })

  fixtureTest('ctx.image() without an image processor is an error', async ({ fixture }) => {
    // The documented contract is a build error. It returned a 0x0 image, so a
    // site shipped every <img> with width 0 and height 0 and the build passed.
    await fixture.write(
      'contentmap.config.ts',
      config(
        COLLECTION(
          'async (doc, ctx) => ({ title: doc.title, cover: await ctx.image("hero.png") })'
        ) + `\nexport default defineConfig({ collections: { posts }, renderer: markdown() })`
      )
    )
    await fixture.writeBytes('content/hero.png', PNG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()

    expect(result.errors).toBe(1)
    const d = result.diagnostics.find(x => x.code === 'CM_TRANSFORM')
    expect(d?.file).toBe('a.md')
    expect(d?.message).toMatch(/No image processor configured/)
    expect(d?.hint).toMatch(/@contentmap\/image/)
  })

  fixtureTest('a corrupt asset manifest warns', async ({ fixture }) => {
    // Unreadable, it was taken for "nothing emitted yet", so files that were
    // no longer referenced stayed in public/ forever, without a word.
    await fixture.write(
      'contentmap.config.ts',
      config(
        COLLECTION('async (doc, ctx) => ({ title: doc.title, hero: await ctx.asset("hero.png") })')
      ) + `\nexport default defineConfig({ collections: { posts } })`
    )
    await fixture.writeBytes('content/hero.png', PNG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
    await createBuilder({ root: fixture.dir }).build()
    await writeFile(join(fixture.dir, '.contentmap/.cache/assets.json'), '{"hero-')

    const builder = createBuilder({ root: fixture.dir })
    const warnings: string[] = []
    builder.on(e => {
      if (e.type === 'log' && e.level === 'warn') warnings.push(e.message)
    })
    const result = await builder.build()

    expect(result.errors).toBe(0)
    expect(warnings.some(w => w.includes('assets.json'))).toBe(true)
  })

  fixtureTest('deleting content removes its assets', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(
        COLLECTION('async (doc, ctx) => ({ title: doc.title, html: await ctx.markdown() })') +
          `\nexport default defineConfig({ collections: { posts }, renderer: markdown(), images: image() })`
      )
    )
    await fixture.writeBytes('content/hero.png', PNG)
    await fixture.writeBytes('content/other.gif', GIF)
    await fixture.write('content/a.md', '---\ntitle: A\n---\n![h](hero.png)')
    await fixture.write('content/b.md', '---\ntitle: B\n---\n![o](other.gif)')

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const before = await readFile(join(fixture.dir, '.contentmap/posts/b.js'), 'utf8')
    const gifName = /other-[0-9a-f]{8}\.gif/.exec(before)![0]
    await expect(stat(join(fixture.dir, 'public/_content', gifName))).resolves.toBeTruthy()

    // Remove the document that owned it.
    await rm(join(fixture.dir, 'content/b.md'))
    await builder.build()

    // velite leaves these behind forever.
    await expect(stat(join(fixture.dir, 'public/_content', gifName))).rejects.toThrow()
    // The asset the surviving document still uses must remain.
    const a = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    const pngName = /hero-[0-9a-f]{8}\.png/.exec(a)![0]
    await expect(stat(join(fixture.dir, 'public/_content', pngName))).resolves.toBeTruthy()
  })

  fixtureTest(
    'a changed image invalidates the documents that reference it',
    async ({ fixture }) => {
      await fixture.write(
        'contentmap.config.ts',
        config(
          COLLECTION('async (doc, ctx) => ({ title: doc.title, html: await ctx.markdown() })') +
            `\nexport default defineConfig({ collections: { posts }, renderer: markdown(), images: image() })`
        )
      )
      await fixture.writeBytes('content/hero.png', PNG)
      await fixture.write('content/a.md', '---\ntitle: A\n---\n![h](hero.png)')

      const builder = createBuilder({ root: fixture.dir })
      await builder.build()
      const first = /hero-[0-9a-f]{8}\.png/.exec(
        await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
      )![0]

      // Replace the image. The markdown file is untouched, so velite's
      // content-file-only invalidation keeps serving the old fingerprint.
      await new Promise(r => setTimeout(r, 10))
      await writeFile(join(fixture.dir, 'content/hero.png'), GIF)
      await builder.build()

      const second = /hero-[0-9a-f]{8}\.(png|gif)/.exec(
        await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
      )![0]
      expect(second).not.toBe(first)
      await expect(stat(join(fixture.dir, 'public/_content', second))).resolves.toBeTruthy()
      await expect(stat(join(fixture.dir, 'public/_content', first))).rejects.toThrow()
    }
  )

  fixtureTest(
    'works without an image processor, degrading to a plain copy',
    async ({ fixture }) => {
      await fixture.write(
        'contentmap.config.ts',
        config(
          COLLECTION(
            'async (doc, ctx) => ({ title: doc.title, logo: await ctx.asset("hero.png") })'
          ) + `\nexport default defineConfig({ collections: { posts }, renderer: markdown() })`,
          false
        )
      )
      await fixture.writeBytes('content/hero.png', PNG)
      await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

      const result = await createBuilder({ root: fixture.dir }).build()
      expect(result.errors).toBe(0)
      const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
      expect(doc).toMatch(/logo: "\/_content\/hero-[0-9a-f]{8}\.png"/)
    }
  )

  fixtureTest('a missing asset names the file rather than crashing', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(
        COLLECTION(
          'async (doc, ctx) => ({ title: doc.title, logo: await ctx.asset("nope.png") })'
        ) +
          `\nexport default defineConfig({ collections: { posts }, renderer: markdown(), images: image() })`
      )
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBeGreaterThan(0)
    const d = result.diagnostics.find(x => x.code === 'CM_TRANSFORM')
    expect(d?.file).toBe('a.md')
  })
})

describe('asset safety', () => {
  const cfg = (transform: string, extra = '') =>
    config(
      COLLECTION(transform) +
        `\nexport default defineConfig({ collections: { posts }, renderer: markdown(), images: image()${extra} })`
    )
  const RENDER = 'async (doc, ctx) => ({ title: doc.title, html: await ctx.markdown() })'

  fixtureTest('never deletes files it did not write', async ({ fixture }) => {
    // The assets directory lives inside public/, which belongs to the user.
    // Listing it and removing everything unrecognised destroys favicons,
    // robots.txt and anything another tool put beside our output.
    await fixture.write('contentmap.config.ts', cfg(RENDER))
    await fixture.writeBytes('content/hero.png', PNG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\n![h](hero.png)')
    await fixture.write('public/_content/robots.txt', 'user file')
    await fixture.write('public/_content/favicon.ico', 'icon')

    await createBuilder({ root: fixture.dir }).build()

    await expect(readFile(join(fixture.dir, 'public/_content/robots.txt'), 'utf8')).resolves.toBe(
      'user file'
    )
    await expect(stat(join(fixture.dir, 'public/_content/favicon.ico'))).resolves.toBeTruthy()
  })

  fixtureTest('still removes assets it wrote once nothing references them', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', cfg(RENDER))
    await fixture.writeBytes('content/hero.png', PNG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\n![h](hero.png)')

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const name = /hero-[0-9a-f]{8}\.png/.exec(
      await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    )![0]
    await expect(stat(join(fixture.dir, 'public/_content', name))).resolves.toBeTruthy()

    await fixture.write('content/a.md', '---\ntitle: A\n---\nno image now')
    await builder.build()
    await expect(stat(join(fixture.dir, 'public/_content', name))).rejects.toThrow()
  })

  fixtureTest('refuses to copy a file from outside the project root', async ({ fixture }) => {
    // Otherwise `../../../etc/x.png` publishes a file the author never meant to.
    await fixture.write('contentmap.config.ts', cfg(RENDER))
    await fixture.writeBytes('outside.png', PNG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\n![x](../../outside.png)')

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(doc).toContain('../../outside.png')
    const emitted = await readdir(join(fixture.dir, 'public/_content')).catch(() => [])
    expect(emitted.filter(n => n.startsWith('outside'))).toEqual([])
  })

  fixtureTest('copies an image beside content that lives outside the root', async ({ fixture }) => {
    // A monorepo app reading `../../content/posts` is a supported layout, but
    // every image beside those posts was refused as "outside the project
    // root": the build exited 0 and the HTML kept a src that 404s.
    await fixture.write(
      'apps/web/contentmap.config.ts',
      config(`
const posts = defineCollection({
  name: 'posts', directory: '../../content/posts', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: ${RENDER}
})
export default defineConfig({ collections: { posts }, renderer: markdown(), images: image() })`)
    )
    await fixture.writeBytes('content/posts/cover.png', PNG)
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\n![c](./cover.png)')

    const result = await createBuilder({ root: join(fixture.dir, 'apps/web') }).build()

    expect(result.errors).toBe(0)
    const doc = await readFile(join(fixture.dir, 'apps/web/.contentmap/posts/a.js'), 'utf8')
    const name = /cover-[0-9a-f]{8}\.png/.exec(doc)?.[0]
    expect(name).toBeDefined()
    await expect(stat(join(fixture.dir, 'apps/web/public/_content', name!))).resolves.toBeTruthy()
  })

  fixtureTest('ctx.asset() rejects an escaping path by name', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      cfg('async (doc, ctx) => ({ title: doc.title, x: await ctx.asset("../../outside.png") })')
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
    const result = await createBuilder({ root: fixture.dir }).build()
    const d = result.diagnostics.find(x => x.code === 'CM_TRANSFORM')
    expect(d?.file).toBe('a.md')
    expect(d?.message).toMatch(/outside the project root/)
  })

  fixtureTest('reads a repeated reference once', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', cfg(RENDER))
    await fixture.writeBytes('content/hero.png', PNG)
    await fixture.write(
      'content/a.md',
      '---\ntitle: A\n---\n![a](hero.png)\n![b](hero.png)\n![c](hero.png)'
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    // all three resolve to the same content-addressed name
    expect([...doc.matchAll(/hero-[0-9a-f]{8}\.png/g)]).toHaveLength(3)
  })

  fixtureTest('finds a file whose name needs escaping in a url', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', cfg(RENDER))
    await fixture.writeBytes('content/c# & 100%.png', PNG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\n![x](c%23%20%26%20100%25.png)')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics).toEqual([])
    const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(doc).toMatch(/c-100-[0-9a-f]{8}\.png/)
  })

  fixtureTest('leaves a malformed percent-escape alone', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', cfg(RENDER))
    await fixture.write('content/a.md', '---\ntitle: A\n---\n![x](bad%zz.png)')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    expect(result.documents).toBe(1)
  })

  fixtureTest('refuses two different files under one hashless name', async ({ fixture }) => {
    // With `[name].[ext]`, a/cover.png and b/cover.png both became cover.png:
    // one silently replaced the other and both documents showed it.
    const COVER =
      'async (doc, ctx) => ({ title: doc.title, cover: await ctx.asset("./cover.png") })'
    await fixture.write(
      'contentmap.config.ts',
      cfg(COVER, `, output: { assetsName: '[name].[ext]' }`)
    )
    await fixture.writeBytes('content/a/cover.png', PNG)
    await fixture.writeBytes('content/b/cover.png', GIF)
    await fixture.write('content/a/index.md', '---\ntitle: A\n---\nx')
    await fixture.write('content/b/index.md', '---\ntitle: B\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()

    expect(result.errors).toBe(1)
    const d = result.diagnostics.find(x => x.code === 'CM_TRANSFORM')
    expect(d?.message).toMatch(/both emit "cover\.png"/)
    expect(d?.hint).toMatch(/\[hash\]/)
  })

  fixtureTest('refuses the same collision when one document is cached', async ({ fixture }) => {
    // In a long-lived builder the first document is reused and never
    // registers again, so only the readoption can see the clash.
    const COVER =
      'async (doc, ctx) => ({ title: doc.title, cover: await ctx.asset("./cover.png") })'
    await fixture.write(
      'contentmap.config.ts',
      cfg(COVER, `, output: { assetsName: '[name].[ext]' }`)
    )
    await fixture.writeBytes('content/a/cover.png', PNG)
    await fixture.write('content/a/index.md', '---\ntitle: A\n---\nx')
    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).errors).toBe(0)

    await fixture.writeBytes('content/b/cover.png', GIF)
    await fixture.write('content/b/index.md', '---\ntitle: B\n---\nx')
    const second = await builder.build()

    expect(second.errors).toBe(1)
    expect(second.diagnostics[0]?.message).toMatch(/both emit "cover\.png"/)
  })

  fixtureTest('accepts one file referenced twice under a hashless name', async ({ fixture }) => {
    const COVER =
      'async (doc, ctx) => ({ title: doc.title, cover: await ctx.asset("../cover.png") })'
    await fixture.write(
      'contentmap.config.ts',
      cfg(COVER, `, output: { assetsName: '[name].[ext]' }`)
    )
    await fixture.writeBytes('content/cover.png', PNG)
    await fixture.write('content/a/index.md', '---\ntitle: A\n---\nx')
    await fixture.write('content/b/index.md', '---\ntitle: B\n---\nx')

    expect((await createBuilder({ root: fixture.dir }).build()).errors).toBe(0)
  })

  fixtureTest('recopies a same-size replacement under a hashless name', async ({ fixture }) => {
    // The copier skipped a target of the right size, trusting the hash in the
    // filename. Without `[hash]` there is none, so a replacement of the same
    // size never reached the public directory.
    const COVER =
      'async (doc, ctx) => ({ title: doc.title, cover: await ctx.asset("./cover.txt") })'
    await fixture.write(
      'contentmap.config.ts',
      cfg(COVER, `, output: { assetsName: '[name].[ext]' }`)
    )
    await fixture.write('content/cover.txt', 'first')
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
    await createBuilder({ root: fixture.dir }).build()

    await fixture.write('content/cover.txt', 'other')
    await createBuilder({ root: fixture.dir }).build()

    await expect(readFile(join(fixture.dir, 'public/_content/cover.txt'), 'utf8')).resolves.toBe(
      'other'
    )
  })

  fixtureTest('derivations alone do not copy assets', async ({ fixture }) => {
    // plain()/toc()/readingTime() contain no URLs, so rewriting during them
    // would copy files for a document that never emits their links.
    await fixture.write(
      'contentmap.config.ts',
      cfg('async (doc, ctx) => ({ title: doc.title, words: (await ctx.readingTime()).words })')
    )
    await fixture.writeBytes('content/hero.png', PNG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\n![h](hero.png) some words here')

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    const emitted = await readdir(join(fixture.dir, 'public/_content')).catch(() => [])
    expect(emitted).toEqual([])
  })
})
