import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, vi } from 'vitest'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { contentmap, type ContentmapPluginOptions, type ViteEnvLike } from '../src/index.ts'

const SRC = pathToFileURL(join(import.meta.dirname, '../../contentmap/src/index.ts')).href

async function seed(fixture: Fixture): Promise<void> {
  await fixture.write(
    'contentmap.config.ts',
    `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), draft: z.boolean().default(false) }),
  draft: doc => doc.draft
})
export default defineConfig({ collections: { posts } })
`
  )
  await fixture.write('content/live.md', '---\ntitle: Live\n---\nbody')
  await fixture.write('content/wip.md', '---\ntitle: Wip\ndraft: true\n---\nbody')
}

/** Whether the generated output carries the draft. */
const hasDraft = async (fixture: Fixture): Promise<boolean> =>
  (await fixture.read('.contentmap/posts/index.js')).includes('Wip')

/** Start Vite up to the end of the first build, as `nodeEnv` would have it. */
async function start(
  fixture: Fixture,
  nodeEnv: string,
  env: ViteEnvLike,
  options: ContentmapPluginOptions = {}
) {
  vi.stubEnv('NODE_ENV', nodeEnv)
  const plugin = contentmap(options)
  await plugin.config?.({ root: fixture.dir }, env)
  await plugin.configResolved?.({ root: fixture.dir, command: env.command })
  return plugin
}

afterEach(() => void vi.unstubAllEnvs())

describe('drafts', () => {
  for (const [what, nodeEnv, env, included] of [
    ['`vite dev` includes them', 'development', { command: 'serve' }, true],
    ['`vite build` leaves them out', 'production', { command: 'build' }, false],
    // NODE_ENV=development is exported in plenty of shells.
    ['`vite build` does whatever NODE_ENV says', 'development', { command: 'build' }, false],
    // Astro syncs content through a temporary Vite server while it builds.
    ['a server inside `astro build` leaves them out', 'production', { command: 'serve' }, false],
    ['`vite preview` leaves them out', 'development', { command: 'serve', isPreview: true }, false],
    ['Vitest leaves them out', 'test', { command: 'serve' }, false]
  ] as const) {
    fixtureTest(what, async ({ fixture }) => {
      await seed(fixture)
      const plugin = await start(fixture, nodeEnv, env)
      expect(await hasDraft(fixture)).toBe(included)
      await plugin.buildEnd?.()
    })
  }

  fixtureTest('a build never reuses what a dev server built', async ({ fixture }) => {
    // Both in one process, the server still open: they shared one session, so
    // the build would have shipped the server's output, drafts and all.
    await seed(fixture)
    const server = await start(fixture, 'development', { command: 'serve' })
    expect(await hasDraft(fixture)).toBe(true)
    const build = await start(fixture, 'development', { command: 'build' })
    expect(await hasDraft(fixture)).toBe(false)
    await build.buildEnd?.()
    await server.buildEnd?.()
  })

  fixtureTest('the option wins over both', async ({ fixture }) => {
    await seed(fixture)
    const preview = await start(fixture, 'production', { command: 'build' }, { drafts: true })
    expect(await hasDraft(fixture)).toBe(true)
    await preview.buildEnd?.()
    const dev = await start(fixture, 'development', { command: 'serve' }, { drafts: false })
    expect(await hasDraft(fixture)).toBe(false)
    await dev.buildEnd?.()
    // What `process.env.VERCEL_ENV === 'preview' || undefined` is elsewhere.
    const unset = await start(fixture, 'development', { command: 'serve' }, { drafts: undefined })
    expect(await hasDraft(fixture)).toBe(true)
    await unset.buildEnd?.()
  })
})
