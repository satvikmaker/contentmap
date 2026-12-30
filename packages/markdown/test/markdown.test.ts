import { describe, expect, it } from 'vitest'
import { markdown } from '../src/index.ts'
import { createTransformContext } from '../../contentmap/src/render/context.ts'
import { slugify } from '../../contentmap/src/render/derive.ts'
import type { DocumentMeta, TocEntry } from '../../contentmap/src/types.ts'

const meta: DocumentMeta = {
  id: 'a',
  filePath: 'a.md',
  fileName: 'a.md',
  directory: '.',
  extension: '.md',
  path: 'a',
  slug: 'a',
  digest: 'x'
}

const ctx = (body: string) =>
  createTransformContext({
    meta,
    body,
    path: '/tmp/a.md',
    renderer: markdown(),
    logger: { info() {}, warn() {}, debug() {} }
  })

const flat = (entries: readonly TocEntry[]): TocEntry[] =>
  entries.flatMap(entry => [entry, ...flat(entry.children)])

describe('table of contents', () => {
  // Every TOC entry is a link to an anchor. One the HTML did not emit is a
  // dead link, and one the HTML has but the TOC misses is a section nobody
  // can reach from it.
  const source = [
    '# Title',
    '',
    'Setext Section',
    '--------------',
    '',
    '> ## Quoted Section',
    '',
    '## Install `contentmap`',
    '',
    '## Setext Section',
    ''
  ].join('\n')

  const anchors = (html: string) => [...html.matchAll(/<h[1-6] id="([^"]*)"/g)].map(m => m[1])

  it('lists exactly the headings the HTML has, with the same ids', async () => {
    const c = ctx(source)
    const html = await c.markdown()
    const toc = flat(await c.toc({ minDepth: 1, maxDepth: 6 }))

    expect(toc.map(entry => entry.id)).toEqual(anchors(html))
  })

  it('includes setext and blockquote headings', async () => {
    const toc = flat(await ctx(source).toc())
    expect(toc.map(entry => entry.text)).toEqual(
      expect.arrayContaining(['Setext Section', 'Quoted Section'])
    )
  })

  it('keeps inline code in the text and the id', async () => {
    // The scanner blanked code spans before reading the heading, so the TOC
    // said `install` and the HTML said `install-contentmap`.
    const entry = flat(await ctx(source).toc()).find(e => e.text.startsWith('Install'))
    expect(entry).toEqual(
      expect.objectContaining({ text: 'Install contentmap', id: 'install-contentmap' })
    )
  })

  it.each([
    // The marks of emphasis were deleted wherever they stood, so the id of
    // `snake_case` was `snakecase`, and tags were kept as if they were words.
    ['The `snake_case` option', 'the-snake_case-option'],
    ['A snake_case word and _emphasis_', 'a-snake_case-word-and-emphasis'],
    ['Press <kbd>Esc</kbd>', 'press-esc'],
    ['**Bold** [link](/x) ~~old~~', 'bold-link-old'],
    ['ガイド', 'ガイド'],
    ['Q &amp; A', 'q-a']
  ])('## %s -> #%s', async (heading, id) => {
    const c = ctx(`## ${heading}\n`)
    expect(anchors(await c.markdown())).toEqual([id])
    expect(flat(await c.toc()).map(entry => entry.id)).toEqual([id])
  })

  it('numbers a repeated heading the way the HTML does', async () => {
    // The setext heading the scanner missed left the ATX one with the bare
    // slug, which the HTML had already given to the first.
    const ids = flat(await ctx(source).toc()).map(entry => entry.id)
    expect(ids).toContain('setext-section')
    expect(ids).toContain('setext-section-1')
  })

  it('never gives two headings the same id', async () => {
    // The second `Intro` is `intro-1`, which is also what `Intro 1` slugs
    // to. Counting repeats of the base alone gave both of them `intro-1`.
    const c = ctx(['## Intro', '## Intro', '## Intro 1', '## Intro', ''].join('\n\n'))
    const ids = anchors(await c.markdown())

    expect(ids).toEqual(['intro', 'intro-1', 'intro-1-1', 'intro-2'])
    expect(flat(await c.toc()).map(entry => entry.id)).toEqual(ids)
  })
})

describe('the id of a heading', () => {
  // It was made from the heading's source with some of the markdown taken
  // out. What was left in went into the id: `## Q&amp;A` was `qampa`, and an
  // `<a id="old"></a>` kept for old links put its own markup in there.
  it('is the slug of the text a reader sees', async () => {
    const headings = [
      'Q&amp;A',
      '&copy; 2020 Caf&eacute;',
      'Install <a id="old"></a>',
      'New <em class="x">and</em> shiny',
      'The [guide][ref]',
      'The [guide](https://example.com/a_(b))',
      'A `<div>` and `&amp;`',
      'A snake_case name',
      '2 \\* 3',
      'Later <!-- soon --> on',
      '**Bold**, _it_ and ~~gone~~'
    ]
    for (const heading of headings) {
      const c = ctx(`## ${heading}\n\n[ref]: https://example.com`)
      const [entry] = await c.toc()
      expect(entry?.id, heading).toBe(slugify(entry!.text))
      expect(await c.markdown()).toContain(`<h2 id="${entry?.id}">`)
    }
  })

  it('has the words of an image, and the source of what an extension adds', async () => {
    const emoji = {
      name: 'emoji',
      level: 'inline' as const,
      start: (source: string) => source.indexOf(':'),
      tokenizer(source: string) {
        const match = /^:([a-z]+):/.exec(source)
        return match ? { type: 'emoji', raw: match[0], name: match[1] } : undefined
      },
      renderer: () => '<i class="e"></i>'
    }
    const html = await markdown({ extensions: [{ extensions: [emoji] }] }).toHtml({
      body: '## ![Our logo](./a.png) here\n\n## Ship it :rocket:',
      path: 'a',
      meta
    })
    expect(html).toContain('<h2 id="our-logo-here">')
    expect(html).toContain('<h2 id="ship-it-rocket">')
  })
})

describe('headings written as HTML', () => {
  // marked passes raw HTML through untouched, so `<h2>Raw</h2>` had no id.
  // The TOC is read from the HTML, so it listed the heading with an id it
  // made up, and the link went nowhere. The source scanner the TOC used to
  // come from never saw such a heading, so this arrived with the switch.
  it('get an id the TOC can link to', async () => {
    const c = ctx(
      [
        '## Intro',
        '<h2>Intro</h2>',
        '<h3 class="lede">Fish &amp; <em>chips</em></h3>',
        '<h2 id="kept">Own id</h2>',
        ''
      ].join('\n\n')
    )
    const html = await c.markdown()
    const toc = flat(await c.toc())

    expect(toc.map(entry => entry.id)).toEqual(['intro', 'intro-1', 'fish-chips', 'kept'])
    for (const { id } of toc) expect(html).toContain(`id="${id}"`)
    // Attributes the author wrote are kept.
    expect(html).toContain('<h3 id="fish-chips" class="lede">')
  })

  it('are only looked for where there are tags', async () => {
    // Everything that looked like `<h2>` was given an id, inside a script,
    // an attribute or a comment too. The quotes ended the string or the
    // attribute they landed in, so the page's script no longer parsed, and
    // the commented-out heading took the id of the one below it.
    const body = [
      '<!-- <h2>Part</h2> -->',
      '<h2>Part</h2>',
      '<script>\nroot.innerHTML = "<style></style><h2>Part</h2>"\n</script>',
      '<iframe srcdoc="<h2>Part</h2>"></iframe>',
      '<textarea>\n<h2>Part</h2>\n</textarea>',
      ''
    ].join('\n\n')
    const c = ctx(body)
    const html = await c.markdown()

    expect(html).toContain('<!-- <h2>Part</h2> -->')
    expect(html).toContain('root.innerHTML = "<style></style><h2>Part</h2>"')
    expect(html).toContain('srcdoc="<h2>Part</h2>"')
    expect(html).toContain('<textarea>\n<h2>Part</h2>\n</textarea>')
    expect(html).toContain('<h2 id="part">Part</h2>')
    expect(flat(await c.toc()).map(entry => entry.id)).toEqual(['part'])
  })

  it('are read past a > in an attribute', async () => {
    const c = ctx('<h2 title="a > b" id="own">One</h2>\n\n<h2 title="my id = 3">Two</h2>')
    // marked puts a line break between the two from 18.4 on.
    expect((await c.markdown()).replace(/\n/g, '')).toBe(
      '<h2 title="a > b" id="own">One</h2><h2 id="two" title="my id = 3">Two</h2>'
    )
    expect(flat(await c.toc()).map(entry => entry.id)).toEqual(['own', 'two'])
  })

  it('are left alone when headingIds is off', async () => {
    const c = createTransformContext({
      meta,
      body: '<h2>Raw</h2>',
      path: '/tmp/a.md',
      renderer: markdown({ headingIds: false }),
      logger: { info() {}, warn() {}, debug() {} }
    })
    expect(await c.markdown()).toBe('<h2>Raw</h2>')
  })
})

describe('per-call options', () => {
  // `ctx.markdown({ renderer })` hands `renderer` to `toHtml()` as its
  // second argument, which core documents as the renderer's per-call
  // options. markdown() took one argument and dropped it, so the option did
  // nothing at all.
  const withRenderer = (body: string, renderer = markdown()) =>
    createTransformContext({
      meta,
      body,
      path: '/tmp/a.md',
      renderer,
      logger: { info() {}, warn() {}, debug() {} }
    })

  it('applies them to that call, over the configured ones', async () => {
    const c = withRenderer('## One\n\nfirst line\nsecond line')

    const html = await c.markdown({ renderer: { breaks: true, headingIds: false } })
    expect(html).toContain('first line<br>')
    expect(html).toContain('<h2>One</h2>')
    // The configured render, and everything derived from it, is unchanged.
    expect(await c.markdown()).not.toContain('<br>')
    expect(await c.markdown()).toContain('<h2 id="one">')
    expect(await c.toc()).toEqual([expect.objectContaining({ id: 'one' })])
  })

  it('keeps a configured option the call does not set', async () => {
    const shout = { renderer: { strong: () => '<b>!</b>' } }
    const c = withRenderer('**loud**\nnext', markdown({ extensions: [shout] }))

    const html = await c.markdown({ renderer: { breaks: true } })
    expect(html).toContain('<b>!</b>')
    expect(html).toContain('<br>')
  })

  it('sees an options object that changed since the last call', async () => {
    // The instance was remembered by the object alone, so one object changed
    // from document to document kept rendering as it had for the first.
    const renderer = { breaks: true }
    const c = withRenderer('one\ntwo')
    expect(await c.markdown({ renderer })).toBe('<p>one<br>two</p>\n')
    renderer.breaks = false
    expect(await c.markdown({ renderer })).toBe('<p>one\ntwo</p>\n')
  })

  it('refuses something that is not options', async () => {
    // In an async function, as a transform is: marked renders synchronously,
    // so the error leaves ctx.markdown() as a throw, not a rejection.
    const call = async () => withRenderer('# A').markdown({ renderer: 'breaks' })
    await expect(call()).rejects.toThrow(/takes markdown\(\) options/)
  })
})

describe('an async marked extension', () => {
  // marked waits between reading a document and rendering it when an
  // extension is async, as a highlighter often is, and a build renders many
  // documents at once. They shared one list of taken ids, so whichever page
  // rendered second had `## Intro` as `intro-1`, and which page that was
  // changed from build to build.
  const slow = {
    async: true,
    async walkTokens() {
      await new Promise(resolve => setTimeout(resolve, 2))
    }
  }

  it('does not leak heading ids between documents rendered together', async () => {
    const renderer = markdown({ extensions: [slow] })
    const pages = await Promise.all(
      ['a', 'b', 'c'].map(path =>
        renderer.toHtml({ body: '## Intro\n\n<h2>Intro</h2>', path, meta })
      )
    )
    const page = '<h2 id="intro">Intro</h2>\n<h2 id="intro-1">Intro</h2>'
    expect(pages).toEqual([page, page, page])
  })

  it('does not with per-call options either', async () => {
    const renderer = markdown({ extensions: [slow] })
    const call = { breaks: true }
    const pages = await Promise.all(
      ['a', 'b'].map(path => renderer.toHtml({ body: '## Intro', path, meta }, call))
    )
    expect(pages).toEqual(['<h2 id="intro">Intro</h2>\n', '<h2 id="intro">Intro</h2>\n'])
  })
})

describe('an extension that renders headings', () => {
  // The heading id extension was added last, and marked asks the last
  // renderer first, so with headingIds on, its default, a heading renderer
  // in `extensions` was never called and nothing said so.
  const linked = {
    renderer: {
      heading({ depth, tokens }: { depth: number; tokens: unknown[] }): string | false {
        if (depth !== 2) return false
        const { parser } = this as unknown as { parser: { parseInline(t: unknown[]): string } }
        return `<h2 class="linked">${parser.parseInline(tokens)}</h2>\n`
      }
    }
  }

  it('is used, and its headings get an id', async () => {
    const c = createTransformContext({
      meta,
      body: '## Get *started*\n\n### Install',
      path: '/tmp/a.md',
      renderer: markdown({ extensions: [linked as never] }),
      logger: { info() {}, warn() {}, debug() {} }
    })
    expect(await c.markdown()).toBe(
      '<h2 id="get-started" class="linked">Get <em>started</em></h2>\n<h3 id="install">Install</h3>\n'
    )
    expect(flat(await c.toc()).map(entry => entry.id)).toEqual(['get-started', 'install'])
  })

  it('keeps an id it writes itself', async () => {
    const own = { renderer: { heading: () => '<h2 id="mine">Mine</h2>\n' } }
    const html = await markdown({ extensions: [own] }).toHtml({ body: '## Other', path: 'a', meta })
    expect(html).toBe('<h2 id="mine">Mine</h2>\n')
  })
})

describe('an id a heading has of its own', () => {
  const ids = async (body: string) =>
    [
      ...String(await markdown().toHtml({ body, path: 'a', meta })).matchAll(/<h\d id="([^"]*)"/g)
    ].map(match => match[1])

  it('is not given to another heading, above or below', async () => {
    expect(await ids('## Intro\n\n<h2 id="intro">Start</h2>\n\n## Intro')).toEqual([
      'intro-1',
      'intro',
      'intro-2'
    ])
    // In a quote or a list, and when its text is on a line of its own.
    expect(await ids('## Intro\n\n> <h2 id="intro">\n>\n> Start\n>\n> </h2>')).toEqual([
      'intro-1',
      'intro'
    ])
  })

  it('does not count where it is only shown, or on something else', async () => {
    const shown = '```html\n<h2 id="intro">\n```\n\n<!-- <h2 id="intro">x</h2> -->\n\n'
    expect((await ids(`${shown}## Intro`)).at(-1)).toBe('intro')
    // The usual way to keep an old link working leads to the same place.
    expect(await ids('<a id="intro"></a>\n\n## Intro')).toEqual(['intro'])
    expect(await ids('<h2 title=\' id="intro"\'>Start</h2>\n\n## Intro')).toEqual([
      'start',
      'intro'
    ])
  })
})
