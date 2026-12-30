import { describe, expect, it } from 'vitest'
import { unifiedRenderer } from '../src/index.ts'
import { createTransformContext } from '../../contentmap/src/render/context.ts'
import type { DocumentMeta, Renderer } from '../../contentmap/src/types.ts'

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

const ctx = (body: string, renderer: Renderer = unifiedRenderer()) =>
  createTransformContext({
    meta,
    body,
    path: '/tmp/a.md',
    renderer,
    logger: { info() {}, warn() {}, debug() {} }
  })

describe('per-call options', () => {
  // `ctx.markdown({ renderer })` hands `renderer` to `toHtml()` as its
  // second argument, which core documents as the renderer's per-call
  // options. unifiedRenderer() took one argument and dropped it, so the
  // option did nothing at all.
  it('applies them to that call, over the configured ones', async () => {
    const c = ctx('## One\n\n~~gone~~')

    const html = await c.markdown({ renderer: { headingIds: false, gfm: false } })
    expect(html).toContain('<h2>One</h2>')
    expect(html).not.toContain('<del>')
    // The configured render, and everything derived from it, is unchanged.
    expect(await c.markdown()).toContain('<h2 id="one">')
    expect(await c.markdown()).toContain('<del>gone</del>')
    expect(await c.toc()).toEqual([expect.objectContaining({ id: 'one' })])
  })

  it('keeps a configured option the call does not set', async () => {
    const mark = () => (tree: { children: unknown[] }) => {
      tree.children.push({ type: 'comment', value: 'marked' })
    }
    const c = ctx('## One', unifiedRenderer({ rehypePlugins: [mark] }))

    const html = await c.markdown({ renderer: { headingIds: false } })
    expect(html).toContain('<!--marked-->')
    expect(html).toContain('<h2>One</h2>')
  })

  it('sees an options object that changed since the last call', async () => {
    // The pipeline was remembered by the object alone, so one object changed
    // from document to document kept rendering as it had for the first.
    const renderer = { gfm: true }
    const c = ctx('~~gone~~')
    expect(await c.markdown({ renderer })).toBe('<p><del>gone</del></p>')
    renderer.gfm = false
    expect(await c.markdown({ renderer })).toBe('<p>~~gone~~</p>')
  })

  it('refuses something that is not options', async () => {
    await expect(ctx('# A').markdown({ renderer: ['headingIds'] })).rejects.toThrow(
      /takes unifiedRenderer\(\) options/
    )
  })
})

describe('heading ids', () => {
  it('names a heading that has no letters to make an id from', async () => {
    // rehype-slug gives it `id=""`, so its entry in the contents linked to
    // `#`, the top of the page.
    const c = ctx('## 👍\n\n## Section\n\n## Next')

    const html = await c.markdown()
    const ids = [...html.matchAll(/ id="([^"]*)"/g)].map(match => match[1])
    expect(ids).toEqual(['section-1', 'section', 'next'])
    expect((await c.toc({ flat: true })).map(entry => entry.id)).toEqual(ids)
  })

  it('does not give out the id a heading has of its own', async () => {
    const c = ctx(
      '## Intro\n\n<h2 id="intro">Start</h2>\n\n## Intro\n\n## Intro 1',
      unifiedRenderer({ allowDangerousHtml: true })
    )
    const ids = [...(await c.markdown()).matchAll(/<h2 id="([^"]*)"/g)].map(match => match[1])
    expect(ids).toEqual(['intro-2', 'intro', 'intro-1', 'intro-1-1'])

    const both = ctx(
      '<h2 id="section">One</h2>\n\n## Section\n\n## 👍',
      unifiedRenderer({ allowDangerousHtml: true })
    )
    expect((await both.toc({ flat: true })).map(entry => entry.id)).toEqual([
      'section',
      'section-1',
      'section-2'
    ])
  })

  it('leaves an empty id on anything else as it was written', async () => {
    const c = ctx('<a id="">x</a>', unifiedRenderer({ allowDangerousHtml: true }))
    expect(await c.markdown()).toContain('<a id="">x</a>')
  })
})
