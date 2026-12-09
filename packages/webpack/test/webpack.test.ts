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
function compiler(dir: string, { mode, watchMode }: { mode: string; watchMode: boolean }) {
  const before: (() => Promise<void>)[] = []
  const shutdown: (() => Promise<void>)[] = []
  new ContentmapWebpackPlugin({ root: dir }).apply({
    watchMode,
    options: { mode, resolve: {} },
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

async function until(check: () => Promise<boolean>, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return true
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

  fixtureTest('a production build in watch mode rebuilds on change', async ({ fixture }) => {
    await seed(fixture)
    const run = compiler(fixture.dir, { mode: 'production', watchMode: true })
    try {
      await run.compile()
      await fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
      const index = join(fixture.dir, '.contentmap/posts/index.js')
      expect(await until(async () => (await readFile(index, 'utf8')).includes('"b"'))).toBe(true)
    } finally {
      await run.close()
    }
  })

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
    const readme = readFileSync(join(import.meta.dirname, '../README.md'), 'utf8')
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

  fixtureTest('watch mode prints them on a rebuild', async ({ fixture }) => {
    await seed(fixture, { skip: true })
    const run = compiler(fixture.dir, { mode: 'development', watchMode: true })
    const err = stderr()
    try {
      await run.compile()
      await fixture.write('content/typo.md', TYPO)
      expect(await until(async () => err.output.join('').includes(HINT))).toBe(true)
    } finally {
      err.restore()
      await run.close()
    }
  })
})
