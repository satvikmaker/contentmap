import { describe, expect } from 'vitest'
import { mkdir, symlink } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { lockfileDigest } from '../src/config/load.ts'
import { resolveConfig } from '../src/config/resolve.ts'
import { fixtureTest } from './helpers.ts'
const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

/**
 * A schema with no imports. A reload of an edited dependency goes through
 * jiti, which resolves packages from the config's own directory, and a temp
 * fixture has no node_modules to find zod in.
 */
const SCHEMA = `{ '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } }`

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
import { s } from './schema.ts'
const posts = defineCollection({ name: 'posts', directory: 'c', include: '*.md', schema: ${SCHEMA} })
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

  fixtureTest('a reload runs the edited code of an imported file', async ({ fixture }) => {
    // Only the config's URL carried a digest. Node caches every other module
    // by URL for the life of the process, so after editing `schema.ts` a dev
    // server logged "config changed, reloading" and kept the old schema.
    await fixture.write('schema.ts', "export const label = 'first'\n")
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { label } from './schema.ts'
const posts = defineCollection({ name: 'posts', typeName: label, directory: 'c', include: '*.md', schema: ${SCHEMA} })
export default defineConfig({ collections: { posts } })
`
    )
    const before = await resolveConfig({ root: fixture.dir })
    expect(before.collections['posts']?.typeName).toBe('first')

    await fixture.write('schema.ts', "export const label = 'second'\n")
    const after = await resolveConfig({ root: fixture.dir })
    expect(after.collections['posts']?.typeName).toBe('second')
  })

  fixtureTest('and the edited code of one written in plain JavaScript', async ({ fixture }) => {
    // Only TypeScript was compiled again. Plain JavaScript and JSON were left
    // to Node, which still had the first version of each: after an edit to a
    // `plugin.js`, dev logged "config changed, reloading" and ran the old one.
    const load = async (): Promise<string> => {
      const { collections } = await resolveConfig({ root: fixture.dir })
      return String(collections['posts']?.typeName)
    }
    const labels = async (label: string): Promise<void> => {
      await fixture.write('esm.js', `export const esm = '${label}'\n`)
      await fixture.write('common.cjs', `module.exports = { common: '${label}' }\n`)
      await fixture.write('data.json', `{ "json": "${label}" }\n`)
    }
    await fixture.write('package.json', '{ "type": "module" }')
    await fixture.write('through.mjs', "export { esm } from './esm.js'\n")
    await fixture.write(
      'contentmap.config.ts',
      `import { esm } from './through.mjs'
import common from './common.cjs'
import data from './data.json' with { type: 'json' }
const posts = { typeName: [esm, common.common, data.json].join('_'), directory: 'c', include: '*.md', schema: ${SCHEMA} }
export default { collections: { posts } }
`
    )
    await labels('one')
    expect(await load()).toBe('one_one_one')
    await labels('two')
    expect(await load()).toBe('two_two_two')
    await labels('three')
    expect(await load()).toBe('three_three_three')

    // Nor is a mistake in one passed over for the version that worked.
    await fixture.write('esm.js', 'export const = 1\n')
    await expect(load()).rejects.toThrow()
  })

  fixtureTest('follows an alias, a subpath import and a workspace package', async ({ fixture }) => {
    // None starts with a dot, so none was followed: a schema imported as
    // `@/lib/schema` was never watched, and editing it kept `ctx.cache()`.
    await fixture.write(
      'tsconfig.json',
      `{ // as a framework writes it
  "extends": "./tsconfig.base.json", "compilerOptions": { "strict": true, }
}`
    )
    await fixture.write(
      'tsconfig.base.json',
      '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }'
    )
    await fixture.write(
      'package.json',
      '{ "type": "module", "imports": { "#lib/*": "./src/lib/*.ts" } }'
    )
    await fixture.write('src/aliased.ts', "export * from './nested'\nexport const a = 1\n")
    await fixture.write('src/nested.ts', 'export const nested = 1\n')
    await fixture.write('src/lib/subpath.ts', 'export const b = 2\n')
    await fixture.write(
      'packages/shared/package.json',
      '{ "name": "@acme/shared", "type": "module", "exports": { "import": "./shared.ts" } }'
    )
    await fixture.write('packages/shared/shared.ts', 'export const c = 3\n')
    await fixture.write(
      'node_modules/installed/package.json',
      '{ "name": "installed", "type": "module", "exports": "./installed.js" }'
    )
    await fixture.write('node_modules/installed/installed.js', 'export const d = 4\n')
    await mkdir(join(fixture.dir, 'node_modules/@acme'), { recursive: true })
    await symlink(
      join(fixture.dir, 'packages/shared'),
      join(fixture.dir, 'node_modules/@acme/shared'),
      'junction'
    )
    await fixture.write(
      'contentmap.config.ts',
      `import { readFileSync } from 'node:fs'
import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { a } from '@/aliased'
import { b } from '#lib/subpath'
import { c } from '@acme/shared'
import { d } from 'installed'
const posts = defineCollection({ name: 'posts', typeName: 'T' + a + b + c + d, directory: 'c', include: '*.md', schema: ${SCHEMA} })
export default defineConfig({ collections: { posts } })
`
    )
    const before = await resolveConfig({ root: fixture.dir })
    expect(before.collections['posts']?.typeName).toBe('T1234')
    expect(before.configDeps.map(d => basename(d)).sort()).toEqual([
      'aliased.ts',
      'nested.ts',
      'shared.ts',
      'subpath.ts'
    ])

    await fixture.write('src/aliased.ts', "export * from './nested'\nexport const a = 9\n")
    const after = await resolveConfig({ root: fixture.dir })
    expect(after.collections['posts']?.typeName).toBe('T9234')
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

describe('the lockfile digest', () => {
  fixtureTest('reads the nearest lockfile at or above the root', async ({ fixture }) => {
    // A monorepo app has no lockfile of its own: the workspace root's covers it.
    await fixture.write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n")
    await fixture.write('apps/site/package.json', '{}')
    const fromApp = await lockfileDigest(join(fixture.dir, 'apps/site'))
    expect(fromApp).toMatch(/^pnpm-lock\.yaml:[0-9a-f]{40}$/)
    expect(await lockfileDigest(fixture.dir)).toBe(fromApp)

    // A nearer one wins; two in one directory are both counted.
    await fixture.write('apps/site/package-lock.json', '{}')
    await fixture.write('apps/site/yarn.lock', '# yarn\n')
    const own = await lockfileDigest(join(fixture.dir, 'apps/site'))
    expect(own.split('\n').map(line => line.split(':')[0])).toEqual([
      'package-lock.json',
      'yarn.lock'
    ])
  })

  fixtureTest("counts Bun's and Deno's lockfiles", async ({ fixture }) => {
    // A Deno project that installs with `deno install` has only deno.lock, and
    // upgrading a dependency has to invalidate ctx.cache() there too.
    for (const file of ['bun.lock', 'bun.lockb', 'deno.lock']) {
      await fixture.write(`${file}-app/${file}`, '{}')
      expect(await lockfileDigest(join(fixture.dir, `${file}-app`))).toMatch(
        new RegExp(`^${file.replace('.', '\\.')}:[0-9a-f]{40}$`)
      )
    }
  })

  fixtureTest('is empty without a lockfile, and the config still resolves', async ({ fixture }) => {
    expect(await lockfileDigest(fixture.dir)).toBe('')
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
const posts = defineCollection({ name: 'posts', directory: 'c', include: '*.md', schema: ${SCHEMA} })
export default defineConfig({ collections: { posts } })
`
    )
    const without = await resolveConfig({ root: fixture.dir })
    expect(without.configDigest).toMatch(/^[0-9a-f]{64}$/)
  })
})
