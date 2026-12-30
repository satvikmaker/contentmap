import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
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
export default defineConfig({ collections: { posts }, onValidationError: 'skip' })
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
  check: () => Promise<boolean>,
  again?: () => Promise<unknown>,
  ms = 15_000
): Promise<boolean> {
  const end = Date.now() + ms
  let last = Date.now()
  while (Date.now() < end) {
    if (await check()) return true
    if (again && Date.now() - last >= 1_000) {
      last = Date.now()
      await again()
    }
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

  fixtureTest(
    'nuxt dev does',
    async ({ fixture }) => {
      await seed(fixture)
      const { nuxt, hooks } = nuxtFor(fixture.dir, true)
      await contentmapModule().setup({}, nuxt as never)
      try {
        expect(hooks.has('close')).toBe(true)
        const write = () => fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
        await write()
        const index = join(fixture.dir, '.contentmap/posts/index.js')
        expect(
          await until(async () => (await readFile(index, 'utf8')).includes('"b"'), write)
        ).toBe(true)
      } finally {
        await hooks.get('close')?.()
      }
    },
    30_000
  )
})

describe('output.dir', () => {
  fixtureTest(
    'restarts Nuxt when the contentmap config moves it',
    async ({ fixture }) => {
      // Nuxt reads the alias once, as it starts. The content went to the new
      // directory and every import still led to the old one, so nothing changed
      // on the page again until `nuxt dev` was stopped.
      await seed(fixture)
      const { nuxt, hooks } = nuxtFor(fixture.dir, true)
      const called: string[] = []
      await contentmapModule().setup({}, {
        ...nuxt,
        callHook: async (name: string) => void called.push(name)
      } as never)
      try {
        const config = await fixture.read('contentmap.config.ts')
        let title = 0
        const edit = () => fixture.write('content/a.md', `---\ntitle: A${title++}\n---\nbody`)
        await edit()
        const index = join(fixture.dir, '.contentmap/posts/index.js')
        expect(await until(async () => /A\d/.test(await readFile(index, 'utf8')), edit)).toBe(true)
        expect(called).toEqual([])

        const move = () =>
          fixture.write(
            'contentmap.config.ts',
            config.replace('{ collections:', `{ output: { dir: 'moved' }, collections:`)
          )
        await move()
        expect(await until(async () => called.includes('restart'), move)).toBe(true)
      } finally {
        await hooks.get('close')?.()
      }
    },
    30_000
  )
})

describe('a relative root', () => {
  let cwd: string
  beforeEach(() => {
    cwd = process.cwd()
  })
  afterEach(() => process.chdir(cwd))

  fixtureTest('starts from Nuxt’s rootDir, not the current directory', async ({ fixture }) => {
    // `nuxt build apps/web` from the root of a repository found no config
    // there, where the same nuxt.config.ts built from apps/web.
    await seed(fixture)
    const { nuxt } = nuxtFor(join(fixture.dir, 'web'), false)
    await fixture.write('elsewhere/deeper/.keep', '')
    process.chdir(join(fixture.dir, 'elsewhere/deeper'))
    await contentmapModule().setup({ root: '..' }, nuxt as never)
    expect(nuxt.options.alias).toEqual({
      'contentmap/generated': join(fixture.dir, '.contentmap')
    })
  })
})

describe('server routes', () => {
  fixtureTest('have Nitro bundle the content, so that it watches it', async ({ fixture }) => {
    // Nitro left the module out of its dev bundle and imported it from disk,
    // which Node does once per process: a route for a feed or a sitemap went
    // on serving what it had at startup, while the pages showed every edit.
    await seed(fixture)
    const { nuxt } = nuxtFor(fixture.dir, false)
    const own = /some-package/
    Object.assign(nuxt.options, { nitro: { externals: { inline: [own], trace: false } } })
    await contentmapModule().setup({}, nuxt as never)
    expect(nuxt.options.nitro).toMatchObject({
      externals: { inline: [own, join(fixture.dir, '.contentmap')], trace: false }
    })
  })
})

// A misspelt key, kept with a warning under `onValidationError: 'skip'`.
// `contentmap build` prints the warning; the integration printed nothing.
const TYPO = '---\ntitel: Typo\n---\nbody'
// The misspelt key as the did-you-mean hint quotes it. Matching the key rather
// than the sentence keeps these tests about whether the warning is printed,
// not about the hint's wording, which core corrects separately.
const HINT = '"titel"'

function stderr(): { output: string[]; restore(): void } {
  const output: string[] = []
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    output.push(String(chunk))
    return true
  })
  return { output, restore: () => spy.mockRestore() }
}

describe('warnings', () => {
  fixtureTest('nuxt build prints them', async ({ fixture }) => {
    await seed(fixture)
    await fixture.write('content/typo.md', TYPO)
    const { nuxt } = nuxtFor(fixture.dir, false)
    const err = stderr()
    try {
      await contentmapModule().setup({}, nuxt as never)
    } finally {
      err.restore()
    }
    expect(err.output.join('')).toContain('typo.md')
    expect(err.output.join('')).toContain(HINT)
  })

  fixtureTest(
    'nuxt dev prints them on a rebuild',
    async ({ fixture }) => {
      await seed(fixture)
      const { nuxt, hooks } = nuxtFor(fixture.dir, true)
      const err = stderr()
      try {
        await contentmapModule().setup({}, nuxt as never)
        const write = () => fixture.write('content/typo.md', TYPO)
        await write()
        expect(await until(async () => err.output.join('').includes(HINT), write)).toBe(true)
      } finally {
        err.restore()
        await hooks.get('close')?.()
      }
    },
    30_000
  )
})

/** `seed` with a draft in it, and the collection told which one it is. */
async function seedDraft(fixture: Fixture) {
  await seed(fixture)
  const config = await fixture.read('contentmap.config.ts')
  await fixture.write(
    'contentmap.config.ts',
    config.replace(
      'z.object({ title: z.string() })',
      'z.object({ title: z.string(), draft: z.boolean().default(false) }), draft: doc => doc.draft'
    )
  )
  await fixture.write('content/wip.md', '---\ntitle: Wip\ndraft: true\n---\nbody')
}

/** Whether the generated output carries the draft. */
const hasDraft = async (fixture: Fixture): Promise<boolean> =>
  (await fixture.read('.contentmap/posts/index.js')).includes('Wip')

describe('drafts', () => {
  for (const [what, dev, options, included] of [
    ['`nuxt dev` includes them', true, {}, true],
    ['`nuxt build` leaves them out', false, {}, false],
    ['`drafts: true` includes them in a build', false, { drafts: true }, true],
    ['`drafts: false` leaves them out of dev', true, { drafts: false }, false]
  ] as const) {
    fixtureTest(what, async ({ fixture }) => {
      await seedDraft(fixture)
      const { nuxt, hooks } = nuxtFor(fixture.dir, dev)
      await contentmapModule(options).setup({}, nuxt as never)
      expect(await hasDraft(fixture)).toBe(included)
      await hooks.get('close')?.()
    })
  }
})
