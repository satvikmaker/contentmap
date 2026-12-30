import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { realpath } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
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
    // The OS can still be releasing handles from a watcher that has only just
    // closed, and a dev session a test does not wait for may write one file
    // more. Not left to `maxRetries` alone, which Deno does not have.
    for (let left = 5; ; left--) {
      try {
        await rm(raw, { recursive: true, force: true, maxRetries: 5 })
        break
      } catch (error) {
        if (left === 0) throw error
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
  }
})

/**
 * Import a fixture's generated module, as an application does.
 *
 * It imports `contentmap/runtime`, so the fixture gets a package of that name
 * holding this repository's source as JavaScript. Re-exporting the source would
 * do on Node, but Deno does not load a .ts file from inside a package.
 */
export async function importGenerated(
  fixture: Fixture,
  file = '.contentmap/index.js'
): Promise<Record<string, any>> {
  const runtime = await readFile(resolve(import.meta.dirname, '../src/runtime/index.ts'), 'utf8')
  await fixture.write(
    'node_modules/contentmap/package.json',
    '{ "name": "contentmap", "type": "module", "exports": { "./runtime": "./runtime.js" } }'
  )
  await fixture.write('node_modules/contentmap/runtime.js', stripTypeScriptTypes(runtime))
  // The query makes each import of a rebuilt module a new one.
  const url = `${pathToFileURL(join(fixture.dir, file)).href}?${importCount++}`
  return (await import(/* @vite-ignore */ url)) as Record<string, any>
}

let importCount = 0

export const CONFIG = (body: string): string =>
  `import { defineConfig, defineCollection } from 'contentmap'\nimport { z } from 'zod'\n\n${body}\n`
