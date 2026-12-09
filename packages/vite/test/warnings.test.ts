import { describe, expect, vi } from 'vitest'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createLogger, createServer } from 'vite'
import { fixtureTest } from '../../contentmap/test/helpers.ts'
import { contentmap } from '../src/index.ts'

const CORE = pathToFileURL(resolve(import.meta.dirname, '../../contentmap/src/index.ts')).href

/**
 * A real Vite dev server, and a config saved with a mistake in it.
 *
 * The builder keeps serving the last good config and warns that it did. The
 * plugin read only `build:end`, so under a dev server the warning went
 * nowhere: the edit changed nothing and nothing said why. Found by running the
 * plugin inside an Astro site, where a config importing a package that was not
 * installed yet was silently ignored.
 */
describe('vite dev server warnings', { timeout: 60_000 }, () => {
  fixtureTest('a config edit that fails to load is reported', async ({ fixture }) => {
    const good = `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { z } from 'zod'
export default defineConfig({
  collections: {
    notes: defineCollection({
      directory: 'content', include: '**/*.md',
      schema: z.object({ content: z.string() })
    })
  }
})
`
    const config = await fixture.write('contentmap.config.ts', good)
    await fixture.write('content/note.md', 'A note.\n')

    const warnings: string[] = []
    const logger = createLogger('silent')
    logger.warn = message => void warnings.push(message)

    const server = await createServer({
      configFile: false,
      root: fixture.dir,
      customLogger: logger,
      plugins: [contentmap({ root: fixture.dir, logging: false })],
      server: { port: 0 }
    })
    await server.listen()
    try {
      // Rewritten periodically: a watcher is not reliably live the instant it
      // says it is, and the first write can be lost.
      let last = 0
      await vi.waitFor(
        async () => {
          if (Date.now() - last > 2_000) {
            last = Date.now()
            await writeFile(config, `import broken from './missing.ts'\nexport default broken\n`)
          }
          expect(warnings.join('\n')).toContain('config reload failed, keeping the previous one')
        },
        { timeout: 30_000, interval: 50 }
      )
      expect(warnings.join('\n')).toMatch(/^contentmap: /m)
    } finally {
      await server.close()
    }
  })
})
