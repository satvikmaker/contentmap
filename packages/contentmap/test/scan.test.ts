import { describe, expect } from 'vitest'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveConfig } from '../src/config/resolve.ts'
import { fixtureTest } from './helpers.ts'
const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

describe('config dependency scanning', () => {
  fixtureTest('captures each import syntax', async ({ fixture }) => {
    await fixture.write(
      'schema.ts',
      "import { z } from 'zod'\nexport const S = z.object({ title: z.string() })\n"
    )
    await fixture.write('side.ts', 'export const x = 1\n')
    await fixture.write('multi.ts', 'export const y = 2\n')
    await fixture.write('dyn.ts', 'export const d = 3\n')
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { S } from './schema.ts'
import './side.ts'
import {
  y
} from './multi.ts'
const later = await import('./dyn.ts')
const posts = defineCollection({ name: 'posts', directory: 'c', include: '*.md', schema: S })
export default defineConfig({ collections: { posts } })
`
    )
    const config = await resolveConfig({ root: fixture.dir })
    const names = config.configDeps.map(d => basename(d))
    expect(names, 'named import').toContain('schema.ts')
    expect(names, 'side-effect import').toContain('side.ts')
    expect(names, 'multi-line import').toContain('multi.ts')
    expect(names, 'dynamic import').toContain('dyn.ts')
  })

  fixtureTest('follows imports of imports', async ({ fixture }) => {
    // Only the config's own imports were scanned. A helper imported by
    // `schema.ts` was outside the config digest, so editing it left every
    // `ctx.cache()` result in place, and it was never watched.
    await fixture.write('lib/deep.ts', 'export const deep = 1\n')
    await fixture.write(
      'lib/helper.ts',
      "import { deep } from './deep.ts'\nexport const h = deep\n"
    )
    await fixture.write('schema.ts', "export * from './lib/helper.ts'\nexport const s = 1\n")
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
import { s } from './schema.ts'
const posts = defineCollection({ name: 'posts', directory: 'c', include: '*.md', schema: z.object({}) })
export default defineConfig({ collections: { posts } })
`
    )
    const before = await resolveConfig({ root: fixture.dir })
    expect(before.configDeps.map(d => basename(d)).sort()).toEqual([
      'deep.ts',
      'helper.ts',
      'schema.ts'
    ])

    await fixture.write('lib/deep.ts', 'export const deep = 2\n')
    const after = await resolveConfig({ root: fixture.dir })
    expect(after.configDigest).not.toBe(before.configDigest)
  })

  fixtureTest('survives an import cycle', async ({ fixture }) => {
    await fixture.write('a.ts', "import { b } from './b.ts'\nexport const a = 1\n")
    await fixture.write('b.ts', "import { a } from './a.ts'\nexport const b = 2\n")
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
import { a } from './a.ts'
const posts = defineCollection({ name: 'posts', directory: 'c', include: '*.md', schema: z.object({}) })
export default defineConfig({ collections: { posts } })
`
    )
    const config = await resolveConfig({ root: fixture.dir })
    expect(config.configDeps.map(d => basename(d)).sort()).toEqual(['a.ts', 'b.ts'])
  })
})
