import { describe, expect, it } from 'vitest'
import { markdown } from '../src/index.ts'
import { createTransformContext } from '../../contentmap/src/render/context.ts'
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
