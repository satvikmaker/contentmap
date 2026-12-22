import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer, type InlineConfig, type ViteDevServer } from 'vite'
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

describe('a real dev server', { timeout: 60_000 }, () => {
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
})
