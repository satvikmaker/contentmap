import { describe, expect, vi } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRunnableDevEnvironment, createServer, type RunnableDevEnvironment } from 'vite'
import { fixtureTest } from '../../contentmap/test/helpers.ts'
import { contentmap } from '../src/index.ts'

const CORE = pathToFileURL(resolve(import.meta.dirname, '../../contentmap/src/index.ts')).href

/**
 * A real Vite dev server with a real SSR module runner.
 *
 * The plugin's invalidation was only ever tested against a fake server whose
 * `getModuleById` returned a module for any id at all, and which had no SSR
 * hot channel. That fake was built from the plugin's own assumptions, so it
 * passed whether or not the plugin invalidated the right modules or told the
 * SSR runner anything — and both were wrong (#2). This is the reporter's
 * reproduction, kept as the gate.
 */
describe('vite dev server with an SSR module runner', { timeout: 60_000 }, () => {
  // Not on Deno: Vitest's stand-in for import.meta.resolve throws "Invalid
  // arguments" there, so the plugin, imported from source through Vitest,
  // cannot locate contentmap/runtime. Deno's own import.meta.resolve finds it,
  // and the built plugin runs real Vite builds on Deno in scripts/verify-runtime.mjs.
  fixtureTest.skipIf(process.versions['deno'] !== undefined)(
    'an SSR consumer sees an edit when Vite does not watch the generated output',
    async ({ fixture }) => {
      await fixture.write(
        'contentmap.config.ts',
        `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { z } from 'zod'
export default defineConfig({
  output: { dir: './generated' },
  collections: {
    notes: defineCollection({
      directory: 'content', include: '**/*.md',
      schema: z.object({ content: z.string() })
    })
  }
})
`
      )
      const note = await fixture.write('content/note.md', 'First body.\n')
      // loadAll() reaches the per-document modules, not just the barrel.
      await fixture.write(
        'consumer.ts',
        `import { notes } from 'contentmap/generated'
export default (await notes.loadAll()).map(note => note.content.trim())
`
      )

      const server = await createServer({
        configFile: false,
        root: fixture.dir,
        logLevel: 'silent',
        plugins: [contentmap({ root: fixture.dir, logging: false })],
        server: {
          port: 0,
          // Excluding the output is a reasonable thing to do — it is written
          // by a build, not edited — and it is what takes Vite's own file
          // events out of the picture, leaving only the plugin to invalidate.
          watch: { ignored: ['**/generated/**'] }
        },
        environments: {
          ssr: { dev: { createEnvironment: createRunnableDevEnvironment } }
        }
      })
      await server.listen()
      try {
        const ssr = server.environments.ssr as RunnableDevEnvironment
        const read = async (): Promise<unknown> =>
          ((await ssr.runner.import('/consumer.ts')) as { default: unknown }).default

        expect(await read()).toEqual(['First body.'])

        // Two waits, so a failure says which half broke. First the rebuild
        // reaches the disk — rewritten periodically, because a watcher is not
        // reliably live the instant it says it is and the first write can be
        // lost, while writing on every poll would outpace the debounced build.
        const built = join(fixture.dir, 'generated/notes/note.js')
        let last = 0
        await vi.waitFor(
          async () => {
            if (Date.now() - last > 2_000) {
              last = Date.now()
              await writeFile(note, 'Second body.\n')
            }
            expect(await readFile(built, 'utf8')).toContain('Second body.')
          },
          { timeout: 30_000, interval: 50 }
        )

        // Then the consumer sees it. This is the half that was broken: the
        // file on disk was new and the SSR runner kept executing the old one.
        await vi.waitFor(async () => expect(await read()).toEqual(['Second body.']), {
          timeout: 10_000,
          interval: 50
        })
      } finally {
        await server.close()
      }
    }
  )
})
