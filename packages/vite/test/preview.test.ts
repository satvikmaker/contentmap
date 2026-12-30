import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build, preview, type InlineConfig } from 'vite'
import { describe, expect } from 'vitest'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { contentmap } from '../src/index.ts'

const SRC = pathToFileURL(join(import.meta.dirname, '../../contentmap/src/index.ts')).href

async function seed(fixture: Fixture): Promise<void> {
  await fixture.write(
    'contentmap.config.ts',
    `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { posts } })
`
  )
  await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
  await fixture.write('index.html', '<!doctype html><p>built</p>\n')
}

/** Serve the built site with a real `vite preview`, and return its front page. */
async function previewed(config: InlineConfig): Promise<string> {
  const server = await preview({ ...config, preview: { port: 0, host: '127.0.0.1' } })
  try {
    return await (await fetch(server.resolvedUrls!.local[0]!)).text()
  } finally {
    await server.close()
  }
}

/*
 * `vite preview` serves what `vite build` left in dist and resolves no
 * module, so there is nothing for content to be built for. It was built all
 * the same: `afterBuild` hooks ran again, the output of a dev server running
 * beside it lost its drafts, and in an image holding only the built site it
 * did not start, for want of a contentmap.config.ts.
 */
describe('vite preview', { timeout: 60_000 }, () => {
  const configFor = (fixture: Fixture): InlineConfig => ({
    root: fixture.dir,
    configFile: false,
    logLevel: 'silent',
    plugins: [contentmap()]
  })

  fixtureTest('does not build the content again', async ({ fixture }) => {
    await seed(fixture)
    await build(configFor(fixture))
    const output = join(fixture.dir, '.contentmap')
    await rm(output, { recursive: true })
    expect(await previewed(configFor(fixture))).toContain('built')
    expect(existsSync(output)).toBe(false)
  })

  fixtureTest('starts where the sources are not deployed', async ({ fixture }) => {
    await seed(fixture)
    await build(configFor(fixture))
    for (const path of ['contentmap.config.ts', 'content', '.contentmap']) {
      await rm(join(fixture.dir, path), { recursive: true })
    }
    expect(await previewed(configFor(fixture))).toContain('built')
  })
})
