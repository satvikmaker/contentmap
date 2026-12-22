import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { test } from 'vitest'

export interface Fixture {
  dir: string
  write(relative: string, content: string): Promise<string>
  /** Binary write, creating parent directories like `write` does. */
  writeBytes(relative: string, content: Uint8Array): Promise<string>
  /** Read back a file, rejecting if it was never written. */
  read(relative: string): Promise<string>
}

/**
 * Temp-dir fixture.
 *
 * The realpath() call is load-bearing on macOS: mkdtemp returns /var/... while
 * the OS reports /private/var/..., so any later path comparison silently fails.
 */
export const fixtureTest = test.extend<{ fixture: Fixture }>({
  // eslint-disable-next-line no-empty-pattern
  fixture: async ({}, use) => {
    const raw = await mkdtemp(join(tmpdir(), 'contentmap-'))
    const dir = await realpath(raw)
    await use({
      dir,
      async write(relative, content) {
        const path = join(dir, relative)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, content, 'utf8')
        return path
      },
      async writeBytes(relative, content) {
        const path = join(dir, relative)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, content)
        return path
      },
      async read(relative) {
        return await readFile(join(dir, relative), 'utf8')
      }
    })
    // maxRetries: the OS can still be releasing handles from a watcher that
    // has only just closed.
    await rm(raw, { recursive: true, force: true, maxRetries: 5 })
  }
})

/**
 * Import a fixture's generated module, as an application does.
 *
 * It imports `contentmap/runtime`, so the fixture gets a package of that name
 * that re-exports this repository's source.
 */
export async function importGenerated(
  fixture: Fixture,
  file = '.contentmap/index.js'
): Promise<Record<string, any>> {
  const runtime = pathToFileURL(resolve(import.meta.dirname, '../src/runtime/index.ts')).href
  await fixture.write(
    'node_modules/contentmap/package.json',
    '{ "name": "contentmap", "type": "module", "exports": { "./runtime": "./runtime.js" } }'
  )
  await fixture.write('node_modules/contentmap/runtime.js', `export * from '${runtime}'\n`)
  // The query makes each import of a rebuilt module a new one.
  const url = `${pathToFileURL(join(fixture.dir, file)).href}?${importCount++}`
  return (await import(/* @vite-ignore */ url)) as Record<string, any>
}

let importCount = 0

export const CONFIG = (body: string): string =>
  `import { defineConfig, defineCollection } from 'contentmap'\nimport { z } from 'zod'\n\n${body}\n`
