import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect } from 'vitest'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { contentmap } from '../src/index.ts'

const SRC = pathToFileURL(join(import.meta.dirname, '../../contentmap/src/index.ts')).href

// A misspelt key, kept with a warning under `onValidationError: 'skip'`.
// `contentmap build` prints the warning; `vite build` printed nothing, since
// the plugin reported only when there were errors.
const TYPO = '---\ntitel: Typo\n---\nbody'
// The misspelt key as the did-you-mean hint quotes it. Matching the key rather
// than the sentence keeps these tests about whether the warning is printed,
// not about the hint's wording, which core corrects separately.
const HINT = '"titel"'

async function seed(fixture: Fixture) {
  await fixture.write(
    'contentmap.config.ts',
    `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { posts }, onValidationError: 'skip' })
`
  )
  await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
}

/** Vite's logger, recording by level. */
function logger() {
  const lines: Record<'info' | 'warn' | 'error', string[]> = { info: [], warn: [], error: [] }
  return {
    lines,
    logger: {
      info: (msg: string) => void lines.info.push(msg),
      warn: (msg: string) => void lines.warn.push(msg),
      error: (msg: string) => void lines.error.push(msg)
    }
  }
}

/**
 * Poll `check`, calling `again` every second until it passes.
 *
 * A watcher that reports ready is not always delivering events yet: on macOS
 * fs.watch starts its FSEvents stream asynchronously, and contentmap's watcher
 * says as much. A single write made right after the watcher starts can go
 * unreported, and the test then fails for a reason that has nothing to do
 * with the code under test. Writing again until the rebuild shows keeps these
 * tests about whether a rebuild happens, not about when the OS starts
 * listening.
 */
async function until(
  check: () => boolean,
  again?: () => Promise<unknown>,
  ms = 15_000
): Promise<boolean> {
  const end = Date.now() + ms
  let last = Date.now()
  while (Date.now() < end) {
    if (check()) return true
    if (again && Date.now() - last >= 1_000) {
      last = Date.now()
      await again()
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return false
}

describe('diagnostic warnings', () => {
  fixtureTest('vite build prints them, as warnings', async ({ fixture }) => {
    await seed(fixture)
    await fixture.write('content/typo.md', TYPO)
    const { lines, logger: log } = logger()
    const plugin = contentmap({ root: fixture.dir })
    await plugin.config?.({ root: fixture.dir })
    try {
      await plugin.configResolved?.({ root: fixture.dir, command: 'build', logger: log })
    } finally {
      await plugin.buildEnd?.()
    }
    expect(lines.warn.join('\n')).toContain('typo.md')
    expect(lines.warn.join('\n')).toContain(HINT)
    expect(lines.error).toEqual([])
  })

  fixtureTest('the dev server prints them on a rebuild', async ({ fixture }) => {
    await seed(fixture)
    const { lines, logger: log } = logger()
    const plugin = contentmap({ root: fixture.dir, logging: false })
    await plugin.config?.({ root: fixture.dir })
    await plugin.configResolved?.({ root: fixture.dir, command: 'serve', logger: log })
    // No chokidar-shaped watcher, so the plugin starts its own; no module
    // graph or channels, so a rebuild has nothing to invalidate.
    await plugin.configureServer?.({ watcher: {}, config: { logger: log } } as never)
    try {
      const write = () => fixture.write('content/typo.md', TYPO)
      await write()
      expect(await until(() => lines.warn.some(line => line.includes(HINT)), write)).toBe(true)
    } finally {
      await plugin.buildEnd?.()
    }
  }, 30_000)
})
