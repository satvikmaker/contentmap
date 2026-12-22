import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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

describe('a real dev server', { timeout: 60_000 }, () => {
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
})
