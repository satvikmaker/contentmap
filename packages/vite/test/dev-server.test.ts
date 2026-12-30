import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer, type InlineConfig, type ViteDevServer } from 'vite'
import { describe, expect, vi } from 'vitest'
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
}

/** A real Vite dev server, listening, on a port of the OS's choosing. */
async function serve(fixture: Fixture, config: InlineConfig): Promise<ViteDevServer> {
  const server = await createServer({
    root: fixture.dir,
    logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1' },
    ...config
  })
  await server.listen()
  return server
}

/**
 * Write a document and wait for a rebuild to put it in the output.
 *
 * Written again every two seconds: a watcher is not reliably live the instant
 * its server is, and the first write can be lost.
 */
async function edit(fixture: Fixture, title: string): Promise<void> {
  const path = join(fixture.dir, 'content/a.md')
  let last = 0
  await vi.waitFor(
    async () => {
      if (Date.now() - last > 2_000) {
        last = Date.now()
        await writeFile(path, `---\ntitle: ${title}\n---\nbody`)
      }
      expect(await fixture.read('.contentmap/posts/index.js')).toContain(title)
    },
    { timeout: 15_000, interval: 50 }
  )
}

/** The collection module that `contentmap/generated` leads to on this server. */
async function imported(server: ViteDevServer): Promise<string> {
  const barrel = await server.environments.ssr.pluginContainer.resolveId('contentmap/generated')
  return await readFile(join(dirname(barrel!.id), 'posts/index.js'), 'utf8')
}

/**
 * Save `output.dir` in the contentmap config, then edit a post twice, each
 * time until the module the page imports has it. Twice, because reloading the
 * config builds everything: only the second edit needs the watcher to be
 * writing where the page now looks. Written again every two seconds, for the
 * reason `edit` gives.
 */
async function moveOutput(fixture: Fixture, server: ViteDevServer, dir: string): Promise<void> {
  const config = (await fixture.read('contentmap.config.ts')).replace(/, output: \{.*?\}/, '')
  await fixture.write(
    'contentmap.config.ts',
    config.replace('collections: { posts }', `collections: { posts }, output: { dir: '${dir}' }`)
  )
  for (const title of [`Moved to ${dir}`, `Edited in ${dir}`]) {
    let last = 0
    await vi.waitFor(
      async () => {
        if (Date.now() - last > 2_000) {
          last = Date.now()
          await fixture.write('content/a.md', `---\ntitle: ${title}\n---\nbody`)
        }
        expect(await imported(server)).toContain(title)
      },
      { timeout: 10_000, interval: 50 }
    )
  }
}

describe('a real dev server', { timeout: 60_000 }, () => {
  fixtureTest('does not watch files on their way into place', async ({ fixture }) => {
    // Each generated file is written under another name and renamed. On Deno,
    // Vite's watcher threw over the ones it was too late for, uncaught.
    await seed(fixture)
    const seen: string[] = []
    const server = await serve(fixture, {
      configFile: false,
      plugins: [contentmap()],
      server: { port: 0, host: '127.0.0.1', watch: { ignored: '**/mine/**' } }
    })
    server.watcher.on('all', (_, path) => void seen.push(path))
    try {
      // One that stays, since the watcher is too late for most real ones.
      await vi.waitFor(
        async () => {
          await fixture.write('.contentmap/posts/index.js.1.2.tmp', String(seen.length))
          await fixture.write('mine/x.txt', String(seen.length))
          await fixture.write('.contentmap/posts/other.js', String(Date.now()))
          expect(seen.some(path => path.endsWith('other.js'))).toBe(true)
        },
        { timeout: 15_000, interval: 500 }
      )
      await edit(fixture, 'Edited')
      expect(seen.filter(path => /\.tmp$|mine/.test(path))).toEqual([])
    } finally {
      await server.close()
    }
  })

  fixtureTest('leaves a watcher off that was turned off', async ({ fixture }) => {
    await seed(fixture)
    const server = await serve(fixture, {
      configFile: false,
      plugins: [contentmap()],
      server: { port: 0, host: '127.0.0.1', watch: null }
    })
    try {
      expect(server.config.server.watch).toBeNull()
    } finally {
      await server.close()
    }
  })

  // Vite restarts its server when vite.config or an .env file changes, or on
  // `r`: it starts the next server, then closes the last one and its watcher.
  // The builder went on listening to the closed watcher, so no content edit
  // after that did anything until `vite dev` was started again.
  fixtureTest('still rebuilds after Vite restarts it', async ({ fixture }) => {
    await seed(fixture)
    // An inline plugin is the same instance on both sides of a restart.
    const server = await serve(fixture, { configFile: false, plugins: [contentmap()] })
    try {
      await edit(fixture, 'Before')
      await server.restart()
      await edit(fixture, 'After one')
      await server.restart()
      await edit(fixture, 'After two')
    } finally {
      await server.close()
    }
  })

  fixtureTest('and when the restart evaluates vite.config again', async ({ fixture }) => {
    // The usual case: the config file is loaded again, so the next server has
    // a plugin instance of its own.
    await seed(fixture)
    const global = globalThis as Record<string, unknown>
    let instances = 0
    global['__contentmapVite'] = () => (instances++, contentmap())
    const configFile = await fixture.write(
      'vite.config.mjs',
      'export default { plugins: [globalThis.__contentmapVite()] }\n'
    )
    const server = await serve(fixture, { configFile })
    try {
      await edit(fixture, 'Before')
      await server.restart()
      await edit(fixture, 'After')
      expect(instances).toBe(2)
    } finally {
      await server.close()
      delete global['__contentmapVite']
    }
  })

  fixtureTest('stops on the first Ctrl-C', async ({ fixture }) => {
    // Node exits on SIGINT only while nothing listens for it. The plugin
    // listened, once, to close its watcher: the first Ctrl-C did that and
    // nothing else, and `vite dev` ran on until the second.
    await seed(fixture)
    const listening = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]
    const without = await serve(fixture, { configFile: false })
    const vites = listening()
    await without.close()
    const server = await serve(fixture, { configFile: false, plugins: [contentmap()] })
    try {
      expect(listening()).toEqual(vites)
    } finally {
      await server.close()
    }
  })

  fixtureTest('writes to a new outDir after a restart', async ({ fixture }) => {
    // The next server starts before the last one closes, and took over its
    // builder: imports pointed at a directory nothing had written to.
    await seed(fixture)
    const first = contentmap({ logging: false })
    const second = contentmap({ logging: false, outDir: 'generated' })
    for (const plugin of [first, second]) {
      await plugin.config?.({ root: fixture.dir }, { command: 'serve' })
      await plugin.configResolved?.({ root: fixture.dir, command: 'serve' })
    }
    await first.buildEnd?.()
    expect(await fixture.read('generated/posts/index.js')).toContain('A')
    await second.buildEnd?.()
  })

  // The import resolves through an alias Vite read when it started. The
  // watcher reloaded the config and wrote to the new directory, the alias
  // went on leading to the old one, and no edit reached the page any more.
  fixtureTest('follows output.dir when the contentmap config moves it', async ({ fixture }) => {
    await seed(fixture)
    const server = await serve(fixture, { configFile: false, plugins: [contentmap()] })
    try {
      await edit(fixture, 'Before')
      await moveOutput(fixture, server, 'one')
      await moveOutput(fixture, server, 'two')
      // And back: the builder that wrote to `one` has moved on to `two`, and
      // must not be taken for this one.
      await moveOutput(fixture, server, 'one')
    } finally {
      await server.close()
    }
  })
})
