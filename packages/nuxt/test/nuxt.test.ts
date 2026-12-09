import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect } from 'vitest'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { contentmapModule } from '../src/index.ts'

const SRC = pathToFileURL(join(import.meta.dirname, '../../contentmap/src/index.ts')).href

async function seed(fixture: Fixture) {
  await fixture.write(
    'contentmap.config.ts',
    `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { posts } })
`
  )
  await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
}

/** The Nuxt object a module is handed, recording the hooks it registers. */
function nuxtFor(root: string, dev: boolean) {
  const hooks = new Map<string, () => Promise<void>>()
  return {
    hooks,
    nuxt: {
      options: { rootDir: root, alias: {}, dev, nitro: {}, typescript: {} },
      hook(name: string, cb: () => Promise<void>) {
        hooks.set(name, cb)
      }
    }
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function until(check: () => Promise<boolean>, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return true
    await sleep(100)
  }
  return false
}

describe('watching', () => {
  fixtureTest('nuxt build does not start a watcher', async ({ fixture }) => {
    // `watch` defaults to true, and was the only thing checked, so `nuxt
    // build` watched the content for as long as the process lived.
    await seed(fixture)
    const { nuxt, hooks } = nuxtFor(fixture.dir, false)
    await contentmapModule().setup({}, nuxt as never)
    expect(hooks.has('close')).toBe(false)

    await fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
    await sleep(1500)
    const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(index).toContain('"a"')
    expect(index).not.toContain('"b"')
  })

  fixtureTest('nuxt dev does', async ({ fixture }) => {
    await seed(fixture)
    const { nuxt, hooks } = nuxtFor(fixture.dir, true)
    await contentmapModule().setup({}, nuxt as never)
    try {
      expect(hooks.has('close')).toBe(true)
      await fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
      const index = join(fixture.dir, '.contentmap/posts/index.js')
      expect(await until(async () => (await readFile(index, 'utf8')).includes('"b"'))).toBe(true)
    } finally {
      await hooks.get('close')?.()
    }
  })
})
