import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, vi } from 'vitest'
import webpack, { type Compiler, type Configuration, type MultiCompiler } from 'webpack'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { ContentmapWebpackPlugin, type WebpackPluginOptions } from '../src/index.ts'

/*
 * webpack.test.ts hands the plugin an object shaped like a compiler. What is
 * tested here is how the plugin follows webpack through several compiles and
 * several compilers, and a stand-in would only repeat what we assume of it.
 */

const SRC = pathToFileURL(join(import.meta.dirname, '../../contentmap/src/index.ts')).href

const CONFIG = `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), draft: z.boolean().default(false) }),
  draft: doc => doc.draft
})
export default defineConfig({ collections: { posts } })
`

async function seed(fixture: Fixture, dir = '.'): Promise<void> {
  await fixture.write(join(dir, 'contentmap.config.ts'), CONFIG)
  await fixture.write(join(dir, 'content/a.md'), '---\ntitle: A\n---\nbody')
  await fixture.write(join(dir, 'entry.js'), 'console.log(1)\n')
}

function configFor(
  fixture: Fixture,
  { name = 'main', options, ...rest }: Configuration & { options?: WebpackPluginOptions } = {}
): Configuration {
  return {
    name,
    mode: 'production',
    context: fixture.dir,
    entry: join(fixture.dir, 'entry.js'),
    output: { path: join(fixture.dir, 'dist', name) },
    plugins: [new ContentmapWebpackPlugin(options ?? { root: fixture.dir })],
    ...rest
  }
}

const run = (compiler: Compiler | MultiCompiler): Promise<void> =>
  new Promise((resolve, reject) => {
    compiler.run((error: Error | null) => (error ? reject(error) : resolve()))
  })

/** Start watching, and wait for the first compile. */
const watch = (compiler: Compiler | MultiCompiler): Promise<void> =>
  new Promise((resolve, reject) => {
    compiler.watch({}, (error: Error | null) => (error ? reject(error) : resolve()))
  })

const close = (compiler: Compiler | MultiCompiler): Promise<void> =>
  new Promise(resolve => compiler.close(() => resolve()))

const index = (fixture: Fixture, dir = '.contentmap'): Promise<string> =>
  fixture.read(join(dir, 'posts/index.js'))

/** Save a post, again every second as a watcher may miss the first, until it is built. */
async function edit(fixture: Fixture, title: string): Promise<boolean> {
  const end = Date.now() + 10_000
  for (let last = 0; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) {
    if (Date.now() - last > 1_000) {
      last = Date.now()
      await fixture.write('content/a.md', `---\ntitle: ${title}\n---\nbody`)
    }
    if ((await index(fixture)).includes(title)) return true
  }
  return false
}

describe('several compilers of one project', { timeout: 40_000 }, () => {
  fixtureTest('keep rebuilding after one of them closes', async ({ fixture }) => {
    // They share one builder. The first to close took it along, and the other
    // went on watching with content that no longer changed.
    await seed(fixture)
    const [first, second] = ['one', 'two'].map(name => webpack(configFor(fixture, { name })))
    try {
      await Promise.all([watch(first!), watch(second!)])
      expect(await edit(fixture, 'Both open')).toBe(true)
      await close(first!)
      expect(await edit(fixture, 'One open')).toBe(true)
    } finally {
      await close(second!)
    }
  })

  // `[{ mode: 'development' }, { mode: 'production' }]` under `--watch`. They
  // share one build, made for whichever compiled first, so the development
  // bundle had its drafts shipped in the production one.
  for (const order of [
    ['development', 'production'],
    ['production', 'development']
  ] as const) {
    fixtureTest(`leave drafts out of a production one, ${order[0]} first`, async ({ fixture }) => {
      await seed(fixture)
      await fixture.write('content/wip.md', '---\ntitle: Wip\ndraft: true\n---\nbody')
      const compiler = webpack(order.map(mode => configFor(fixture, { name: mode, mode })))
      try {
        await watch(compiler)
        expect(await index(fixture)).not.toContain('Wip')
      } finally {
        await close(compiler)
      }
    })
  }

  fixtureTest('do not hand a dev server’s drafts to a later build', async ({ fixture }) => {
    await seed(fixture)
    await fixture.write('content/wip.md', '---\ntitle: Wip\ndraft: true\n---\nbody')
    const server = webpack(configFor(fixture, { name: 'dev', mode: 'development' }))
    try {
      await watch(server)
      expect(await index(fixture)).toContain('Wip')
      const build = webpack(configFor(fixture))
      await run(build).finally(() => close(build))
      expect(await index(fixture)).not.toContain('Wip')
    } finally {
      await close(server)
    }
  })

  fixtureTest('fail a one-off build that a watching one would report', async ({ fixture }) => {
    // Sharing the watching one's build, it shared its tolerance as well: the
    // invalid post was missing from the bundle, and the build passed.
    await seed(fixture)
    await fixture.write('content/broken.md', '---\nheading: no title\n---\nbody')
    const watching = webpack(configFor(fixture, { name: 'watching' }))
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      await watch(watching)
      const build = webpack(configFor(fixture))
      await expect(run(build).finally(() => close(build))).rejects.toThrow('broken.md')
    } finally {
      stderr.mockRestore()
      await close(watching)
    }
  })
})
