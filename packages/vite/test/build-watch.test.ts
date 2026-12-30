import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build, createLogger } from 'vite'
import { afterEach, describe, expect, vi } from 'vitest'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'

const src = (path: string): string =>
  JSON.stringify(pathToFileURL(join(import.meta.dirname, '../..', path)).href)

async function seed(fixture: Fixture): Promise<void> {
  await fixture.write(
    'contentmap.config.ts',
    `import { appendFileSync } from 'node:fs'
import { defineConfig, defineCollection } from ${src('contentmap/src/index.ts')}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })
})
export default defineConfig({
  collections: { posts },
  afterBuild: ctx => appendFileSync(ctx.root + '/builds.log', 'built\\n')
})
`
  )
  await fixture.write('content/a.md', '---\ntitle: FirstTitle\n---\nbody')
  await fixture.write('index.html', '<script type="module" src="/main.js"></script>')
  await fixture.write(
    'main.js',
    "import { posts } from 'contentmap/generated'\nconsole.log(posts.all().map(p => p.title))\n"
  )
}

const bundle = async (fixture: Fixture): Promise<string> => {
  const assets = join(fixture.dir, 'dist/assets')
  const files = await readdir(assets)
  return (await Promise.all(files.map(file => readFile(join(assets, file), 'utf8')))).join('')
}

describe('vite build --watch', { timeout: 60_000 }, () => {
  fixtureTest('bundles content again when it changes', async ({ fixture }) => {
    // The first bundle closed the builder, so nothing rewrote the generated
    // modules and an edited post stayed as it was until the next command.
    await seed(fixture)
    const { contentmap } = await import('../src/index.ts')
    const watcher = (await build({
      root: fixture.dir,
      logLevel: 'silent',
      configFile: false,
      plugins: [contentmap({ logging: false }) as never],
      build: { watch: {} }
    })) as unknown as { close(): Promise<void> }
    try {
      await vi.waitFor(async () => expect(await bundle(fixture)).toContain('FirstTitle'), {
        timeout: 20_000,
        interval: 50
      })
      let last = 0
      await vi.waitFor(
        async () => {
          // Again every two seconds: a watcher is not live the instant it starts.
          if (Date.now() - last > 2_000) {
            last = Date.now()
            await writeFile(join(fixture.dir, 'content/a.md'), '---\ntitle: SecondTitle\n---\nbody')
          }
          expect(await bundle(fixture)).toContain('SecondTitle')
        },
        { timeout: 20_000, interval: 50 }
      )
    } finally {
      await watcher.close()
    }
  })
})

describe('a changed output.dir', { timeout: 60_000 }, () => {
  fixtureTest('is said to need vite build started again', async ({ fixture }) => {
    // The dev server is restarted for it. A build has nothing to restart, and
    // went on bundling the old directory, which nothing writes any more,
    // without a word.
    await seed(fixture)
    const { contentmap } = await import('../src/index.ts')
    const warnings: string[] = []
    const customLogger = createLogger('silent')
    customLogger.warn = message => void warnings.push(message)
    const watcher = (await build({
      root: fixture.dir,
      customLogger,
      configFile: false,
      plugins: [contentmap({ logging: false }) as never],
      build: { watch: {} }
    })) as unknown as { close(): Promise<void> }
    try {
      const config = await fixture.read('contentmap.config.ts')
      const moved = config.replace('collections:', "output: { dir: 'moved' }, collections:")
      let last = 0
      const told = () => warnings.filter(message => message.includes('`output.dir` changed'))
      await vi.waitFor(
        async () => {
          if (Date.now() - last > 2_000) {
            last = Date.now()
            await fixture.write('contentmap.config.ts', moved)
          }
          expect(told()).toHaveLength(1)
        },
        { timeout: 20_000, interval: 50 }
      )
      await fixture.write('content/a.md', '---\ntitle: SecondTitle\n---\nbody')
      await vi.waitFor(
        async () =>
          expect(await fixture.read('moved/posts/index.js').catch(() => '')).toContain(
            'SecondTitle'
          ),
        { timeout: 20_000, interval: 50 }
      )
      expect(told()).toHaveLength(1)
    } finally {
      await watcher.close()
    }
  })
})

describe('the worker threads of a build', () => {
  afterEach(() => {
    vi.doUnmock('node:worker_threads')
    vi.resetModules()
    delete process.env['__CONTENTMAP_VITE_BUILT']
  })

  /** Load the plugin as a thread would, with nothing in module state, and run it. */
  async function load(fixture: Fixture, isMainThread: boolean) {
    vi.resetModules()
    vi.doMock('node:worker_threads', async original => ({
      ...(await original<typeof import('node:worker_threads')>()),
      isMainThread
    }))
    const { contentmap } = await import('../src/index.ts')
    const plugin = contentmap({ logging: false })
    const config = await plugin.config?.({ root: fixture.dir }, { command: 'build' })
    await plugin.configResolved?.({ root: fixture.dir, command: 'build' })
    await plugin.buildEnd?.()
    return config as { resolve: { alias: Record<string, string> } }
  }

  fixtureTest('do not build the content again', async ({ fixture }) => {
    // SvelteKit analyses and prerenders in threads that load the Vite config,
    // so every hook ran three times for one `vite build`.
    await seed(fixture)
    await load(fixture, true)
    const { resolve } = await load(fixture, false)
    expect(await fixture.read('builds.log')).toBe('built\n')
    // It still has to find what the main thread built.
    expect(resolve.alias['contentmap/generated']).toBe(join(fixture.dir, '.contentmap'))

    // The next build in the same process is a build of its own.
    await load(fixture, true)
    expect(await fixture.read('builds.log')).toBe('built\nbuilt\n')
  })

  fixtureTest('build it when nothing has', async ({ fixture }) => {
    await seed(fixture)
    await load(fixture, false)
    expect(await fixture.read('builds.log')).toBe('built\n')
  })
})
