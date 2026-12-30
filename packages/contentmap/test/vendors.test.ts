import { describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBuilder } from '../src/builder.ts'
import { dotPath, validate } from '../src/validate/standard.ts'
import { fixtureTest } from './helpers.ts'

const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

/**
 * Every Standard Schema vendor must produce the same diagnostic structure.
 *
 * content-collections renders `- [object Object]:` for every valibot issue,
 * because the spec allows a path segment to be either a PropertyKey or a
 * `{ key }` object and it interpolates the raw array. A tool that claims to be
 * validator-agnostic has to prove it on more than zod.
 */
const VENDORS = [
  {
    name: 'zod',
    imports: `import { z } from 'zod'`,
    schema: `z.object({ title: z.string(), nested: z.object({ deep: z.string() }) })`
  },
  {
    name: 'valibot',
    imports: `import * as v from 'valibot'`,
    schema: `v.object({ title: v.string(), nested: v.object({ deep: v.string() }) })`
  },
  {
    name: 'arktype',
    // arktype's Type is CALLABLE, which a `typeof === "object"` guard rejects.
    imports: `import { type } from 'arktype'`,
    schema: `type({ title: 'string', nested: { deep: 'string' } })`
  },
  {
    name: 'effect',
    imports: `import { Schema } from 'effect'`,
    schema: `Schema.standardSchemaV1(Schema.Struct({ title: Schema.String, nested: Schema.Struct({ deep: Schema.String }) }))`
  }
] as const

describe('standard schema vendors', () => {
  for (const vendor of VENDORS) {
    fixtureTest(`${vendor.name}: reports field paths identically`, async ({ fixture }) => {
      await fixture.write(
        'contentmap.config.ts',
        `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}\n` +
          `${vendor.imports}\n` +
          `const posts = defineCollection({\n` +
          `  name: 'posts', directory: 'content', include: '**/*.md',\n` +
          `  schema: ${vendor.schema}\n` +
          `})\n` +
          `export default defineConfig({ collections: { posts } })\n`
      )
      await fixture.write('content/bad.md', '---\ntitle: 5\nnested:\n  deep: 6\n---\nx')

      const result = await createBuilder({ root: fixture.dir }).build()
      const fields = result.diagnostics
        .filter(d => d.code === 'CM_VALIDATION')
        .map(d => d.field)
        .sort()

      expect(fields, `${vendor.name} produced: ${JSON.stringify(fields)}`).toEqual([
        'nested.deep',
        'title'
      ])

      for (const d of result.diagnostics.filter(x => x.code === 'CM_VALIDATION')) {
        // no "[object Object]", no comma-joined paths, always a real message
        expect(d.field).not.toContain('[object')
        expect(d.field).not.toContain(',')
        expect(d.message.length).toBeGreaterThan(0)
        expect(d.file).toBe('bad.md')
      }
    })
  }

  // One that allows no other keys, without and with the body declared.
  const STRICT = {
    zod: [
      `z.strictObject({ title: z.string() })`,
      `z.strictObject({ title: z.string(), content: z.string().max(3).optional() })`
    ],
    valibot: [
      `v.strictObject({ title: v.string() })`,
      `v.strictObject({ title: v.string(), content: v.optional(v.pipe(v.string(), v.maxLength(3))) })`
    ],
    arktype: [
      `type({ '+': 'reject', title: 'string' })`,
      `type({ '+': 'reject', title: 'string', 'content?': 'string <= 3' })`
    ],
    effect: [
      `Schema.standardSchemaV1(Schema.Struct({ title: Schema.String }), { onExcessProperty: 'error', errors: 'all' })`,
      `Schema.standardSchemaV1(Schema.Struct({ title: Schema.String, content: Schema.optional(Schema.String.pipe(Schema.maxLength(3))) }), { onExcessProperty: 'error', errors: 'all' })`
    ]
  }

  for (const { name, imports } of VENDORS) {
    fixtureTest(`${name}: a strict schema need not declare the body`, async ({ fixture }) => {
      // The body is put in as `content`, so every document failed over a key
      // that is in none of the files.
      const [strict, declared] = STRICT[name]
      await fixture.write(
        'contentmap.config.ts',
        `${imports}
const files = { directory: 'content', include: '*.md' }
const record = { id: 'a', data: { title: 'A' }, body: 'the body', digest: '1' }
export default { onValidationError: 'skip', collections: {
  posts: { ...files, schema: ${strict}, transform: (doc, ctx) => ({ ...doc, body: ctx.body }) },
  short: { ...files, include: 'a.md', schema: ${declared} },
  remote: { schema: ${strict}, loader: { name: 'mine', load: () => ({ records: [record] }) },
    transform: async (doc, ctx) => ({ ...doc, all: (await ctx.siblings()).length }) }
} }
`
      )
      await fixture.write('content/a.md', '---\ntitle: A\n---\nthe body')
      await fixture.write('content/b.md', '---\ntitle: B\nextra: 1\n---\nthe body')

      const builder = createBuilder({ root: fixture.dir })
      const { diagnostics } = await builder.build()
      expect(builder.documentsOf('posts')).toMatchObject([{ title: 'A', body: 'the body' }])
      expect(builder.documentsOf('remote')).toMatchObject([{ title: 'A', all: 0 }])
      // What is wrong is still said: a key of the file, and nothing of `content`.
      const said = (collection: string) =>
        diagnostics
          .filter(d => d.collection === collection)
          .map(d => `${d.field ?? ''}: ${d.message}`)
      expect(said('posts').join()).toContain('extra')
      expect(said('posts').join()).not.toContain('content')
      expect(said('remote')).toEqual([])
      // And a body the schema does describe has to match.
      expect(builder.documentsOf('short')).toEqual([])
      expect(diagnostics.find(d => d.collection === 'short')?.field).toBe('content')
    })
  }

  it('renders both spec path-segment forms', () => {
    // PropertyKey form (zod, arktype) and { key } object form (valibot)
    expect(dotPath(['nested', 'deep'])).toBe('nested.deep')
    expect(dotPath([{ key: 'nested' }, { key: 'deep' }])).toBe('nested.deep')
    expect(dotPath(['list', 0, 'a'])).toBe('list[0].a')
    expect(dotPath([{ key: 'list' }, { key: 0 }, { key: 'a' }])).toBe('list[0].a')
  })

  it('takes the synchronous fast path when a vendor is sync', async () => {
    const sync = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: (value: unknown) => ({ value: value as Record<string, unknown> })
      }
    }
    const promise = sync['~standard'].validate({ a: 1 })
    expect(promise).not.toBeInstanceOf(Promise)
    await expect(validate(sync, { a: 1 })).resolves.toEqual({ ok: true, value: { a: 1 } })
  })
})
