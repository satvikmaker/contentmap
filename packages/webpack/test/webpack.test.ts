import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { BuildFailedError } from '../../contentmap/src/index.ts'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { ContentmapWebpackPlugin } from '../src/index.ts'

const SRC = pathToFileURL(join(import.meta.dirname, '../../contentmap/src/index.ts')).href

async function seed(fixture: Fixture, { skip = false } = {}) {
  await fixture.write(
    'contentmap.config.ts',
    `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { posts }${skip ? ", onValidationError: 'skip'" : ''} })
`
  )
  await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
}

/** A compiler as webpack hands it to a plugin: `watchMode` is set by `compiler.watch()`. */
function compiler(
  dir: string,
  { mode, watchMode, resolve = {} }: { mode: string; watchMode: boolean; resolve?: object }
) {
  const before: (() => Promise<void>)[] = []
  const shutdown: (() => Promise<void>)[] = []
  new ContentmapWebpackPlugin({ root: dir }).apply({
    watchMode,
    options: { mode, resolve },
    hooks: {
      beforeCompile: { tapPromise: (_name: string, fn: () => Promise<void>) => before.push(fn) },
      shutdown: { tapPromise: (_name: string, fn: () => Promise<void>) => shutdown.push(fn) }
    }
  })
  return {
    compile: async () => {
      for (const tap of before) await tap()
    },
    close: async () => {
      for (const tap of shutdown) await tap()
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
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return false
}

describe('watching is whether webpack watches, not the mode', () => {
  // `mode` stood in for "watching": `webpack --mode development` passed
  // invalid content with exit 0, and `webpack --watch --mode production`
  // never rebuilt.
  fixtureTest('a one-off development build fails on an invalid document', async ({ fixture }) => {
    await seed(fixture)
    await fixture.write('content/broken.md', '---\nheading: no title\n---\nbody')
    const run = compiler(fixture.dir, { mode: 'development', watchMode: false })
    try {
      await expect(run.compile()).rejects.toThrow(BuildFailedError)
    } finally {
      await run.close()
    }
  })

  fixtureTest(
    'a production build in watch mode rebuilds on change',
    async ({ fixture }) => {
      await seed(fixture)
      const run = compiler(fixture.dir, { mode: 'production', watchMode: true })
      try {
        await run.compile()
        const write = () => fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
        await write()
        const index = join(fixture.dir, '.contentmap/posts/index.js')
        expect(
          await until(async () => (await readFile(index, 'utf8')).includes('"b"'), write)
        ).toBe(true)
      } finally {
        await run.close()
      }
    },
    30_000
  )

  fixtureTest('watch mode reports an invalid document and carries on', async ({ fixture }) => {
    await seed(fixture)
    await fixture.write('content/broken.md', '---\nheading: no title\n---\nbody')
    const run = compiler(fixture.dir, { mode: 'production', watchMode: true })
    const write = process.stderr.write
    const output: string[] = []
    process.stderr.write = ((chunk: unknown) => (output.push(String(chunk)), true)) as typeof write
    try {
      await run.compile()
    } finally {
      process.stderr.write = write
      await run.close()
    }
    expect(output.join('')).toContain('broken.md')
  })
})

describe('README', () => {
  it('the CommonJS example constructs the plugin', async () => {
    // `const ContentmapWebpackPlugin = require('@contentmap/webpack')` gets the
    // module namespace — require() of an ES module returns it — and
    // `new` on that threw "is not a constructor".
    const readme = readFileSync(join(import.meta.dirname, '../README.md'), 'utf8').replace(
      /\r\n/g,
      '\n'
    )
    const code = readme.match(/```js\n(\/\/ webpack\.config\.js\n[\s\S]*?)```/)?.[1]
    expect(code).toBeDefined()
    const namespace = await import('../src/index.ts')
    const module = { exports: {} as { plugins?: unknown[] } }
    const require = (id: string) => {
      if (id !== '@contentmap/webpack') throw new Error(`unexpected require: ${id}`)
      return namespace
    }
    new Function('require', 'module', code!)(require, module)
    expect(module.exports.plugins?.[0]).toBeInstanceOf(ContentmapWebpackPlugin)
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
  fixtureTest('a build prints them', async ({ fixture }) => {
    await seed(fixture, { skip: true })
    await fixture.write('content/typo.md', TYPO)
    const run = compiler(fixture.dir, { mode: 'production', watchMode: false })
    const err = stderr()
    try {
      await run.compile()
    } finally {
      err.restore()
      await run.close()
    }
    expect(err.output.join('')).toContain('typo.md')
    expect(err.output.join('')).toContain(HINT)
  })

  fixtureTest(
    'watch mode prints them on a rebuild',
    async ({ fixture }) => {
      await seed(fixture, { skip: true })
      const run = compiler(fixture.dir, { mode: 'development', watchMode: true })
      const err = stderr()
      try {
        await run.compile()
        const write = () => fixture.write('content/typo.md', TYPO)
        await write()
        expect(await until(async () => err.output.join('').includes(HINT), write)).toBe(true)
      } finally {
        err.restore()
        await run.close()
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
  for (const [what, mode, watchMode, included] of [
    ['a dev server or `--watch` includes them', 'development', true, true],
    ['a one-off compile leaves them out', 'development', false, false],
    ['a production build leaves them out', 'production', false, false],
    ['so does a production build that watches', 'production', true, false]
  ] as const) {
    fixtureTest(what, async ({ fixture }) => {
      await seedDraft(fixture)
      const webpack = compiler(fixture.dir, { mode, watchMode })
      await webpack.compile()
      expect(await hasDraft(fixture)).toBe(included)
      await webpack.close()
    })
  }
})

describe('the contentmap/generated alias', () => {
  for (const [what, alias, expected] of [
    [
      'is added to a map',
      { '@': '/src' },
      (dir: string) => ({ '@': '/src', 'contentmap/generated': dir })
    ],
    [
      'is added to a list, the other form webpack takes',
      [{ name: '@', alias: '/src' }],
      (dir: string) => [
        { name: '@', alias: '/src' },
        { name: 'contentmap/generated', alias: dir }
      ]
    ]
  ] as const) {
    fixtureTest(what, async ({ fixture }) => {
      await seed(fixture)
      const resolve = { alias }
      const run = compiler(fixture.dir, { mode: 'production', watchMode: false, resolve })
      try {
        // Twice, as a second compile of the same compiler does.
        await run.compile()
        await run.compile()
      } finally {
        await run.close()
      }
      expect(resolve.alias).toEqual(expected(join(fixture.dir, '.contentmap')))
      expect(Object.keys(resolve.alias)).toHaveLength(2)
    })
  }
})
