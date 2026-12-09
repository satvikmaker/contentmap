import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect } from 'vitest'
import { build } from 'vite'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { contentmap } from '../src/index.ts'

const CORE = pathToFileURL(resolve(import.meta.dirname, '../../contentmap/src/index.ts')).href

async function seed(fixture: Fixture) {
  await fixture.write(
    'contentmap.config.ts',
    `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { z } from 'zod'
export default defineConfig({
  collections: {
    notes: defineCollection({ directory: 'content', include: '**/*.md', schema: z.object({ content: z.string() }) })
  }
})
`
  )
  await fixture.write('content/note.md', 'A note.\n')
  await fixture.write('src/index.html', '<!doctype html><p>hi</p>\n')
}

/** `vite build` with the project's Vite config, run from the project directory. */
const viteBuild = (plugin: ReturnType<typeof contentmap>) =>
  build({
    configFile: false,
    root: 'src',
    logLevel: 'silent',
    plugins: [plugin],
    build: { write: false }
  })

/*
 * EN17. With `root: 'src'` the plugin looks for contentmap.config.ts in src/,
 * which is where Vite's root is. contentmap never looks anywhere else, so a
 * monorepo parent's config cannot be picked up by accident. The error told a
 * Vite user to pass `--config`, a CLI flag they have no way to pass.
 */
describe("a config outside Vite's root", { timeout: 60_000 }, () => {
  let cwd: string
  beforeEach(() => {
    cwd = process.cwd()
  })
  afterEach(() => process.chdir(cwd))

  fixtureTest('the error names the plugin option that fixes it', async ({ fixture }) => {
    await seed(fixture)
    process.chdir(fixture.dir)
    const error = await viteBuild(contentmap()).then(
      () => undefined,
      (error: Error) => error
    )
    expect(error?.message).toContain(`No contentmap config found in ${join(fixture.dir, 'src')}`)
    expect(error?.message).toContain("which is Vite's `root`")
    expect(error?.message).toContain(`There is one in ${process.cwd()}`)
    expect(error?.message).toContain("contentmap({ root: '.' })")
    expect(error?.message).not.toContain('--config')
  })

  fixtureTest('and the option does', async ({ fixture }) => {
    await seed(fixture)
    process.chdir(fixture.dir)
    await viteBuild(contentmap({ root: '.' }))
    expect(existsSync(join(fixture.dir, '.contentmap/notes/index.js'))).toBe(true)
  })

  fixtureTest('with no config anywhere, it says how to point at one', async ({ fixture }) => {
    await fixture.write('src/index.html', '<!doctype html><p>hi</p>\n')
    process.chdir(fixture.dir)
    const error = await viteBuild(contentmap()).then(
      () => undefined,
      (error: Error) => error
    )
    expect(error?.message).toContain("contentmap({ root: 'path/to/project' })")
    expect(error?.message).toContain('contentmap({ config:')
    expect(error?.message).not.toContain('--config')
  })
})
