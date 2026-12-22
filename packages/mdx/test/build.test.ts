import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect } from 'vitest'
import { createBuilder } from '../../contentmap/src/builder.ts'
import { fixtureTest } from '../../contentmap/test/helpers.ts'

const at = (path: string) =>
  JSON.stringify(pathToFileURL(join(import.meta.dirname, '../..', path)).href)

/** A 1x1 PNG, and the same with one byte of its pixel changed. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)
const OTHER = Buffer.concat([PNG, Buffer.from([0])])

const CONFIG = `import { defineConfig, defineCollection } from ${at('contentmap/src/index.ts')}
import { mdx } from ${at('mdx/src/index.ts')}
import { image } from ${at('image/src/index.ts')}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.mdx',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({
    ...doc, excerpt: await ctx.excerpt(), toc: await ctx.toc(), code: await ctx.mdx()
  })
})
export default defineConfig({ collections: { posts }, mdx: mdx({ assets: true }), images: image() })
`

describe('in a build', () => {
  fixtureTest('copies the images of an MDX body, and follows them', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.writeBytes('content/a/cover.png', PNG)
    await fixture.write(
      'content/a/post.mdx',
      "---\ntitle: A\n---\nimport x from 'x'\n\nWords.\n\n## Part\n\n![cover](./cover.png)\n"
    )
    const builder = createBuilder({ root: fixture.dir })
    const page = async () => await fixture.read('.contentmap/posts/a__post.js')
    const copies = async () => await readdir(join(fixture.dir, 'public/_content'))

    const first = await builder.build()
    expect(first.diagnostics).toEqual([])
    const [copy, ...rest] = await copies()
    expect(rest).toEqual([])
    expect(copy).toMatch(/^cover-[0-9a-f]{8}\.png$/)
    expect(await page()).toContain(`/_content/${copy}`)
    expect(await page()).toMatch(/width: \\?"1\\?"/)
    // No renderer is configured: the text comes from the compiled page.
    expect(await page()).toContain('excerpt: "Words. Part"')
    expect(await page()).toContain('id: "part"')

    // A new image under the same name: the page is rebuilt to point at it.
    await writeFile(join(fixture.dir, 'content/a/cover.png'), OTHER)
    await builder.build()
    const [next, ...others] = await copies()
    expect(others).toEqual([])
    expect(next).not.toBe(copy)
    expect(await page()).toContain(`/_content/${next}`)

    // One that is gone is an error that names it.
    await fixture.write('content/a/post.mdx', '---\ntitle: A\n---\n![cover](./missing.png)\n')
    const broken = await builder.build()
    expect(broken.errors).toBe(1)
    expect(broken.diagnostics[0]?.message).toContain('missing.png')
  })
})
