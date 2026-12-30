import { describe, expect, it } from 'vitest'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBuilder } from '../src/builder.ts'
import { decode, encode, unencodable } from '../src/cache/codec.ts'
import { fixtureTest, importGenerated } from './helpers.ts'

const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

const head = `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}\nimport { z } from 'zod'\n`

const AUTHORS = `
const authors = defineCollection({
  name: 'authors', directory: 'content/authors', include: '**/*.yaml',
  schema: z.object({ name: z.string() }),
  transform: (doc) => ({ name: doc.name, tag: 'TRANSFORMED' })
})`

const POSTS = (body: string) => `
const posts = defineCollection({
  name: 'posts', directory: 'content/posts', include: '**/*.md',
  schema: z.object({ title: z.string(), author: z.string().optional(), authors: z.array(z.string()).optional() }),
  transform: ${body}
})`

async function seed(fixture: { write: (p: string, c: string) => Promise<string> }) {
  await fixture.write('content/authors/jane.yaml', 'name: Jane')
  await fixture.write('content/authors/bob.yaml', 'name: Bob')
  await fixture.write('content/posts/a.md', '---\ntitle: A\nauthor: jane\n---\nbody')
}

describe('cross-collection references', () => {
  fixtureTest('order in the config does not change the output', async ({ fixture }) => {
    // content-collections mutates a shared array in a sequential loop, so
    // `documents()` returns transformed docs when the target appears earlier
    // and untransformed ones when it appears later (their issue #396).
    const transform =
      'async (doc, ctx) => ({ title: doc.title, author: await ctx.resolve(authors, doc.author ?? "jane") })'

    const outputs: string[] = []
    for (const order of ['{ authors, posts }', '{ posts, authors }']) {
      await fixture.write(
        'contentmap.config.ts',
        `${head}${AUTHORS}${POSTS(transform)}\nexport default defineConfig({ collections: ${order} })`
      )
      await seed(fixture)
      await rm(join(fixture.dir, '.contentmap'), { recursive: true, force: true })
      const result = await createBuilder({ root: fixture.dir }).build()
      expect(result.errors).toBe(0)
      outputs.push(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8'))
    }

    expect(outputs[0]).toBe(outputs[1])
    // and both embed the TRANSFORMED author, never the raw schema output
    expect(outputs[0]).toContain('TRANSFORMED')
  })

  fixtureTest('a broken scalar reference fails the build, naming the file', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, author: await ctx.resolve(authors, doc.author ?? "") })')}\nexport default defineConfig({ collections: { authors, posts } })`
    )
    await seed(fixture)
    await fixture.write('content/posts/bad.md', '---\ntitle: Bad\nauthor: ghost\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBeGreaterThan(0)
    const d = result.diagnostics.find(x => x.file === 'bad.md')
    expect(d?.message).toMatch(/"ghost" not found in collection "authors"/)
  })

  fixtureTest('a broken reference INSIDE A LIST is caught too', async ({ fixture }) => {
    // Contentlayer validates only the scalar case; its source carries
    // `// TODO also check for references in lists`, so this passes silently
    // and the generated types claim documents that do not exist.
    await fixture.write(
      'contentmap.config.ts',
      `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, authors: await ctx.resolveMany(authors, doc.authors ?? []) })')}\nexport default defineConfig({ collections: { authors, posts } })`
    )
    await seed(fixture)
    await fixture.write(
      'content/posts/list.md',
      '---\ntitle: L\nauthors: [jane, ghost, phantom]\n---\nx'
    )

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBeGreaterThan(0)
    const d = result.diagnostics.find(x => x.file === 'list.md')
    // every missing id, not just the first
    expect(d?.message).toContain('ghost')
    expect(d?.message).toContain('phantom')
  })

  fixtureTest('suggests a near miss', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, author: await ctx.resolve(authors, doc.author ?? "") })')}\nexport default defineConfig({ collections: { authors, posts } })`
    )
    await seed(fixture)
    await fixture.write('content/posts/typo.md', '---\ntitle: T\nauthor: jame\n---\nx')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics.find(x => x.file === 'typo.md')?.hint).toMatch(/jane/)
  })

  fixtureTest('an embedded document does not leak build-internal fields', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, author: await ctx.resolve(authors, "jane") })')}\nexport default defineConfig({ collections: { authors, posts } })`
    )
    await seed(fixture)
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    // `digest` is stripped from a document's own _meta; embedding must not
    // put it straight back into the output.
    expect(doc).not.toContain('digest')
  })

  fixtureTest('reference() validates without embedding', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, authorId: await ctx.reference(authors, doc.author ?? "jane") })')}\nexport default defineConfig({ collections: { authors, posts } })`
    )
    await seed(fixture)
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(doc).toContain('authorId: "jane"')
    expect(doc).not.toContain('TRANSFORMED')
  })

  fixtureTest('detects a cycle and names both collections', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}
const a = defineCollection({
  name: 'a', directory: 'content/a', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ title: doc.title, other: (await ctx.documents(b)).length })
})
const b = defineCollection({
  name: 'b', directory: 'content/b', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ title: doc.title, other: (await ctx.documents(a)).length })
})
export default defineConfig({ collections: { a, b } })`
    )
    await fixture.write('content/a/x.md', '---\ntitle: X\n---\nx')
    await fixture.write('content/b/y.md', '---\ntitle: Y\n---\ny')

    await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(
      /Reference cycle between collections: (a -> b -> a|b -> a -> b)/
    )
  })

  const LINKED = (name: string, reads: readonly string[]) => `
const ${name} = defineCollection({
  directory: 'content/${name}', include: '**/*.md', schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => {
    const read = await Promise.all(${JSON.stringify(reads)}.map(name => ctx.documents(name)))
    return { title: doc.title, read: read.flat().map(d => d.title) }
  }
})`

  fixtureTest('detects a cycle between two collections asked for at once', async ({ fixture }) => {
    // Neither is in the chain that demanded the other, so each waited for the
    // other to finish and the build never ended.
    await fixture.write(
      'contentmap.config.ts',
      `${head}${LINKED('a', ['b', 'c'])}${LINKED('b', ['c'])}${LINKED('c', ['b'])}
export default defineConfig({ collections: { a, b, c } })`
    )
    for (const name of ['a', 'b', 'c']) {
      await fixture.write(`content/${name}/x.md`, `---\ntitle: ${name}\n---\nx`)
    }
    await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(
      /Reference cycle between collections: (b -> c -> b|c -> b -> c)/
    )
  })

  fixtureTest('collections asked for at once may share one they both read', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${LINKED('a', ['b', 'c'])}${LINKED('b', ['d', 'c'])}${LINKED('c', ['d'])}${LINKED('d', [])}
export default defineConfig({ collections: { a, b, c, d } })`
    )
    for (const name of ['a', 'b', 'c', 'd']) {
      await fixture.write(`content/${name}/x.md`, `---\ntitle: ${name}\n---\nx`)
    }
    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).errors).toBe(0)
    expect(builder.documentsOf('a')[0]?.['read']).toEqual(['b', 'c'])
    expect((await builder.build()).cacheHits).toBe(4)
  })

  fixtureTest('reports a cycle that an edit introduces', async ({ fixture }) => {
    const reads = (name: string, target: string) => `
const ${name} = defineCollection({
  directory: 'content/${name}', include: '**/*.md', schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({
    title: doc.title, n: doc.title === 'reads' ? (await ctx.documents('${target}')).length : 0
  })
})`
    await fixture.write(
      'contentmap.config.ts',
      `${head}${reads('a', 'b')}${reads('b', 'a')}
export default defineConfig({ collections: { a, b } })`
    )
    await fixture.write('content/a/x.md', '---\ntitle: plain\n---\nx')
    await fixture.write('content/b/y.md', '---\ntitle: reads\n---\ny')
    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).errors).toBe(0)
    await fixture.write('content/a/x.md', '---\ntitle: reads\n---\nedited')
    // `b` is unchanged and was reused as it stood, so only a cold build said so.
    await expect(builder.build()).rejects.toThrow(/Reference cycle between collections/)
  })

  fixtureTest('an unknown collection name suggests a real one', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, n: (await ctx.documents("authurs")).length })')}\nexport default defineConfig({ collections: { authors, posts } })`
    )
    await seed(fixture)
    const result = await createBuilder({ root: fixture.dir }).build()
    const d = result.diagnostics.find(x => x.code === 'CM_TRANSFORM')
    expect(d?.message).toMatch(/Unknown collection "authurs"/)
    expect(d?.hint).toMatch(/authors/)
  })
})

describe('reverse invalidation', () => {
  fixtureTest('editing a referenced document refreshes its referrers', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, author: await ctx.resolve(authors, doc.author ?? "jane") })')}\nexport default defineConfig({ collections: { authors, posts } })`
    )
    await seed(fixture)

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain('"Jane"')

    // The POST is untouched; only the author changes. Contentlayer ships this
    // as a known gap: `// TODO take care of case where embedded document was
    // updated in the meantime`.
    await new Promise(r => setTimeout(r, 10))
    await writeFile(join(fixture.dir, 'content/authors/jane.yaml'), 'name: Jane Updated')
    await builder.build()

    expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain(
      '"Jane Updated"'
    )
  })

  fixtureTest(
    'adding a document invalidates anyone reading the collection',
    async ({ fixture }) => {
      await fixture.write(
        'contentmap.config.ts',
        `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, count: (await ctx.documents(authors)).length })')}\nexport default defineConfig({ collections: { authors, posts } })`
      )
      await seed(fixture)

      const builder = createBuilder({ root: fixture.dir })
      await builder.build()
      expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain(
        'count: 2'
      )

      await new Promise(r => setTimeout(r, 10))
      await fixture.write('content/authors/zoe.yaml', 'name: Zoe')
      await builder.build()
      expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain(
        'count: 3'
      )
    }
  )
})

describe('transform cache', () => {
  const CACHED = `
const posts = defineCollection({
  name: 'posts', directory: 'content/posts', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({
    title: doc.title,
    slow: await ctx.cache({ t: doc.title }, () => ({ at: new Date('2026-01-01'), n: 42 }))
  })
})`

  fixtureTest('persists across builder instances and keeps types', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${CACHED}\nexport default defineConfig({ collections: { posts } })`
    )
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\nx')

    await createBuilder({ root: fixture.dir }).build()
    const cacheDir = join(fixture.dir, '.contentmap/.cache/transforms')
    expect(await readdir(cacheDir)).toEqual(['posts.json'])

    // A fresh builder must reuse the stored value, and a cached Date must
    // still be a Date rather than the string plain JSON would leave behind.
    await rm(join(fixture.dir, '.contentmap/posts'), { recursive: true, force: true })
    const second = await createBuilder({ root: fixture.dir }).build()
    expect(second.errors).toBe(0)
    const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(doc).toContain('new Date("2026-01-01T00:00:00.000Z")')
    expect(doc).toContain('n: 42')
  })

  fixtureTest(
    'gives a warm build what the cold one computed, or computes it again',
    async ({ fixture }) => {
      // A cached Buffer came back as a plain object, so the second build of a
      // project that caches generated images failed in `ctx.emitFile()`.
      await fixture.write(
        'contentmap.config.ts',
        `${head}
const posts = defineCollection({
  directory: 'content/posts', include: '**/*.md', schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => {
    const png = await ctx.cache('png', () => Buffer.from('image'))
    await ctx.emitFile('a.png', png)
    const shape = await ctx.cache('shape', () => ({ area: () => 6 }))
    return { title: doc.title, area: shape.area() }
  }
})
export default defineConfig({ collections: { posts } })`
      )
      await fixture.write('content/posts/a.md', '---\ntitle: A\n---\nx')
      for (let i = 0; i < 2; i++) {
        const builder = createBuilder({ root: fixture.dir })
        const warnings: string[] = []
        builder.on(e => void (e.type === 'log' && e.level === 'warn' && warnings.push(e.message)))
        expect((await builder.build()).diagnostics).toEqual([])
        expect(await fixture.read('.contentmap/files/a.png')).toBe('image')
        expect(builder.documentsOf('posts')[0]?.['area']).toBe(6)
        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toContain('cannot store a result holding a function at `area`')
      }
    }
  )

  fixtureTest('keeps two computations over one input apart', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}
const posts = defineCollection({
  directory: 'content/posts', include: '**/*.md', schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({
    upper: await ctx.cache(doc.title, () => doc.title.toUpperCase()),
    length: await ctx.cache(doc.title, () => doc.title.length)
  })
})
export default defineConfig({ collections: { posts } })`
    )
    await fixture.write('content/posts/a.md', '---\ntitle: hello\n---\nx')
    for (let i = 0; i < 2; i++) {
      const builder = createBuilder({ root: fixture.dir })
      await builder.build()
      // The second build read 5 for both.
      expect(builder.documentsOf('posts')[0]).toMatchObject({ upper: 'HELLO', length: 5 })
    }
  })

  fixtureTest(
    'takes a document id that names something on Object.prototype',
    async ({ fixture }) => {
      await fixture.write(
        'contentmap.config.ts',
        `${head}
globalThis.computed = []
const posts = defineCollection({
  directory: 'content/posts', include: '**/*.md', schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({
    title: await ctx.cache(doc.title, () => (globalThis.computed.push(ctx.meta.id), doc.title))
  })
})
export default defineConfig({ collections: { posts } })`
      )
      for (const id of ['constructor', '__proto__', 'plain']) {
        await fixture.write(`content/posts/${id}.md`, `---\ntitle: ${id}\n---\nx`)
      }
      const before = Object.keys(Object)
      const computed = () => (globalThis as { computed?: string[] }).computed
      await createBuilder({ root: fixture.dir }).build()
      expect(computed()).toHaveLength(3)
      expect(Object.keys(Object)).toEqual(before)
      // Each was stored, so a new process computes none of them again.
      await createBuilder({ root: fixture.dir }).build()
      expect(computed()).toHaveLength(3)
    }
  )

  fixtureTest('garbage-collects entries for deleted documents', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${CACHED}\nexport default defineConfig({ collections: { posts } })`
    )
    for (let i = 0; i < 5; i++) {
      await fixture.write(`content/posts/p${i}.md`, `---\ntitle: P${i}\n---\nx`)
    }
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()

    const file = join(fixture.dir, '.contentmap/.cache/transforms/posts.json')
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toHaveLength(5)

    await rm(join(fixture.dir, 'content/posts/p0.md'))
    await rm(join(fixture.dir, 'content/posts/p1.md'))
    await builder.build()

    // content-collections never removes these; a long-lived project keeps
    // cache entries for documents that no longer exist.
    expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toHaveLength(3)
  })

  fixtureTest('a config change invalidates every cached value', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${CACHED}\nexport default defineConfig({ collections: { posts } })`
    )
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\nx')
    await createBuilder({ root: fixture.dir }).build()
    const before = await readFile(
      join(fixture.dir, '.contentmap/.cache/transforms/posts.json'),
      'utf8'
    )

    await fixture.write(
      'contentmap.config.ts',
      `${head}${CACHED.replace('n: 42', 'n: 99')}\nexport default defineConfig({ collections: { posts } })`
    )
    await createBuilder({ root: fixture.dir }).build()
    const after = await readFile(
      join(fixture.dir, '.contentmap/.cache/transforms/posts.json'),
      'utf8'
    )
    expect(after).not.toBe(before)
    expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain('n: 99')
  })

  fixtureTest('a corrupt cache file warns and is rebuilt', async ({ fixture }) => {
    // A build killed mid-write left half a JSON file, which was read as an
    // empty cache with no word to anyone: every value was silently recomputed.
    await fixture.write(
      'contentmap.config.ts',
      `${head}${CACHED}\nexport default defineConfig({ collections: { posts } })`
    )
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\nx')
    await createBuilder({ root: fixture.dir }).build()
    const file = join(fixture.dir, '.contentmap/.cache/transforms/posts.json')
    await writeFile(file, '{"a":{"k":')

    const builder = createBuilder({ root: fixture.dir })
    const warnings: string[] = []
    builder.on(e => {
      if (e.type === 'log' && e.level === 'warn') warnings.push(e.message)
    })
    const result = await builder.build()

    expect(result.errors).toBe(0)
    expect(warnings.some(w => w.includes('posts.json'))).toBe(true)
    expect(JSON.parse(await readFile(file, 'utf8'))).toHaveProperty('a')
  })
})

describe('cache codec', () => {
  it('round-trips everything the serializer can emit', () => {
    const value = {
      d: new Date('2026-01-01T00:00:00.000Z'),
      m: new Map([['a', 1]]),
      s: new Set([1, 2]),
      b: 10n,
      r: /ab+c/gi,
      u: new URL('https://example.com/x'),
      n: null,
      undef: undefined,
      nested: { deep: [new Date(0)] }
    }
    const out = decode(JSON.parse(JSON.stringify(encode(value)))) as typeof value
    expect(out.d).toBeInstanceOf(Date)
    expect(out.m).toBeInstanceOf(Map)
    expect(out.s).toBeInstanceOf(Set)
    expect(out.b).toBe(10n)
    expect(out.r.source).toBe('ab+c')
    expect(out.u).toBeInstanceOf(URL)
    expect(out.n).toBeNull()
    expect(out.undef).toBeUndefined()
    expect((out.nested.deep[0] as Date).getTime()).toBe(0)
  })

  it('round-trips binary data, NaN and an invalid date', () => {
    const roundTrip = (value: unknown): unknown => decode(JSON.parse(JSON.stringify(encode(value))))
    const png = roundTrip(Buffer.from([137, 80, 78, 71]))
    expect(Buffer.isBuffer(png)).toBe(true)
    expect(png).toEqual(Buffer.from([137, 80, 78, 71]))
    // A view over part of a larger buffer keeps its own part only.
    const vector = roundTrip(new Float32Array([0, 1.5, -2]).subarray(1))
    expect(vector).toEqual(new Float32Array([1.5, -2]))
    expect(roundTrip(new Uint8Array([1, 2]))).toEqual(new Uint8Array([1, 2]))
    expect(roundTrip(new Uint8Array([1, 2]).buffer)).toEqual(new Uint8Array([1, 2]).buffer)
    expect(roundTrip([Number.NaN, Infinity, -Infinity])).toEqual([Number.NaN, Infinity, -Infinity])
    expect((roundTrip(new Date(Number.NaN)) as Date).getTime()).toBeNaN()
  })

  it('decodes the fields of an object that looks like a tag, not the object', () => {
    for (const value of [
      { $: 'date', v: 'not a date' },
      { $: 'map', v: 1 },
      { $: 'object', v: { $: 'set', v: [new Date(0)] } }
    ]) {
      expect(decode(JSON.parse(JSON.stringify(encode(value))))).toEqual(value)
    }
  })

  it('knows what it cannot bring back', () => {
    class Point {
      x = 1
    }
    const loop: Record<string, unknown> = {}
    loop['self'] = loop
    expect(unencodable({ a: [{ render: () => 1 }] })).toBe('a function at `a[0].render`')
    expect(unencodable({ at: new Point() })).toBe('an instance of Point at `at`')
    expect(unencodable(new Map([['k', Symbol('s')]]))).toBe('a symbol at `[1]`')
    expect(unencodable(loop)).toBe('a circular reference at `self`')
    const shared = { n: 1 }
    expect(
      unencodable([shared, shared, new Date(), /x/, 1n, undefined, Buffer.from('x')])
    ).toBeUndefined()
  })

  it('does not mistake a plain object with a $ key for a tag', () => {
    const out = decode(JSON.parse(JSON.stringify(encode({ $: 'not-a-tag', v: 1 })))) as Record<
      string,
      unknown
    >
    expect(out['$']).toBe('not-a-tag')
    expect(out['v']).toBe(1)
  })

  it('keeps a key named __proto__ as a field', () => {
    // Copied by assignment, `__proto__` set the copy's prototype: a cached
    // value or a remote snapshot holding that key lost it on the next build.
    const value = JSON.parse('{ "a": 1, "__proto__": { "polluted": true } }') as object
    const out = decode(JSON.parse(JSON.stringify(encode(value)))) as Record<string, unknown>
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toEqual({ polluted: true })
  })
})

describe('sibling access', () => {
  fixtureTest('works for a collection with a BigInt field', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}
const posts = defineCollection({
  directory: 'content/posts', include: '**/*.md', schema: z.object({ views: z.coerce.bigint() }),
  transform: async (doc, ctx) => ({ views: doc.views, others: (await ctx.siblings()).length })
})
export default defineConfig({ collections: { posts } })`
    )
    await fixture.write('content/posts/a.md', '---\nviews: 1\n---\nx')
    await fixture.write('content/posts/b.md', '---\nviews: 2\n---\nx')
    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).diagnostics).toEqual([])
    expect(builder.documentsOf('posts').map(d => d['others'])).toEqual([1, 1])
  })

  const SIBLINGS = `
const posts = defineCollection({
  name: 'posts', directory: 'content/posts', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({
    title: doc.title,
    related: (await ctx.siblings()).map(s => s.title)
  })
})`

  fixtureTest('gives a document the others in its own collection', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${SIBLINGS}\nexport default defineConfig({ collections: { posts } })`
    )
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\nx')
    await fixture.write('content/posts/b.md', '---\ntitle: B\n---\nx')
    await fixture.write('content/posts/c.md', '---\ntitle: C\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    const a = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(a).toContain('"B"')
    expect(a).toContain('"C"')
    // never itself
    expect(a.match(/"A"/g)).toHaveLength(1)
  })

  fixtureTest('embeds siblings without the build-internal digest', async ({ fixture }) => {
    // A transform that embedded `ctx.siblings()` wrote each sibling's
    // `_meta.digest` into the generated module, which every other path strips.
    await fixture.write(
      'contentmap.config.ts',
      `${head}
const posts = defineCollection({
  name: 'posts', directory: 'content/posts', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ title: doc.title, related: await ctx.siblings() })
})
export default defineConfig({ collections: { posts } })`
    )
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\nx')
    await fixture.write('content/posts/b.md', '---\ntitle: B\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    const a = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(a).toContain('"b.md"')
    expect(a).not.toMatch(/\bdigest\b/)
  })

  fixtureTest('still rebuilds when a sibling changes only in its body', async ({ fixture }) => {
    // The dependency digest of siblings() no longer includes `_meta.digest`
    // (the file's hash), so it must still see a body edit the schema keeps.
    await fixture.write(
      'contentmap.config.ts',
      `${head}
const posts = defineCollection({
  name: 'posts', directory: 'content/posts', include: '**/*.md',
  schema: z.object({ title: z.string(), content: z.string() }),
  transform: async (doc, ctx) => ({ title: doc.title, bodies: (await ctx.siblings()).map(s => s.content) })
})
export default defineConfig({ collections: { posts } })`
    )
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\nx')
    await fixture.write('content/posts/b.md', '---\ntitle: B\n---\nfirst body')
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain(
      'first body'
    )

    await new Promise(r => setTimeout(r, 10))
    await fixture.write('content/posts/b.md', '---\ntitle: B\n---\nsecond body')
    await builder.build()
    expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain(
      'second body'
    )
  })

  fixtureTest('reads the collection once per build, not once per document', async ({ fixture }) => {
    // Every siblings() call stringified and hashed the whole collection for
    // its dependency digest, and every reuse check did it again: quadratic,
    // so 4,000 documents took 30 s to build. The probe counts how often the
    // build reads a sibling's fields in full.
    const n = 150
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
const g = globalThis as { __siblingReads?: number }
const schema = {
  '~standard': {
    version: 1, vendor: 'test',
    validate: (value: Record<string, unknown>) => ({
      value: { ...value, probe: { get read() { g.__siblingReads = (g.__siblingReads ?? 0) + 1; return 1 } } }
    })
  }
}
const posts = defineCollection({
  name: 'posts', directory: 'content/posts', include: '*.md', schema,
  transform: async (doc, ctx) => ({ title: doc.title, count: (await ctx.siblings()).length })
})
export default defineConfig({ collections: { posts } })
`
    )
    for (let i = 0; i < n; i++) {
      await fixture.write(`content/posts/p${i}.md`, `---\ntitle: P${i}\n---\nx`)
    }
    const g = globalThis as { __siblingReads?: number }
    try {
      g.__siblingReads = 0
      const builder = createBuilder({ root: fixture.dir })
      const first = await builder.build()
      expect(first.errors).toBe(0)
      expect(await readFile(join(fixture.dir, '.contentmap/posts/p0.js'), 'utf8')).toContain(
        `count: ${n - 1}`
      )
      expect(g.__siblingReads).toBeLessThan(5 * n)

      // A build that reuses everything checks the digest once, too.
      g.__siblingReads = 0
      await builder.build()
      expect(g.__siblingReads).toBeLessThan(5 * n)
    } finally {
      delete g.__siblingReads
    }
  })

  fixtureTest('rebuilds siblings when a document is added', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${SIBLINGS}\nexport default defineConfig({ collections: { posts } })`
    )
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\nx')
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain(
      'related: []'
    )

    await new Promise(r => setTimeout(r, 10))
    await fixture.write('content/posts/b.md', '---\ntitle: B\n---\nx')
    await builder.build()
    expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain('"B"')
  })

  const PAGES = `
const pages = defineCollection({
  name: 'pages', directory: 'content/pages', include: '**/*.md',
  schema: z.object({ title: z.string(), parent: z.string().optional() }),
  transform: async (doc, ctx) => ({
    ...doc,
    parent: doc.parent ? await ctx.reference('pages', doc.parent) : undefined,
    parentTitle: doc.parent ? (await ctx.resolve(pages, doc.parent)).title : undefined
  })
})
export default defineConfig({ collections: { pages } })`

  fixtureTest('reference() and resolve() reach their own collection', async ({ fixture }) => {
    // A page naming its parent page asked to build its own collection, which
    // was already in the stack: every such build aborted with a "cycle"
    // between a collection and itself.
    await fixture.write('contentmap.config.ts', `${head}${PAGES}`)
    await fixture.write('content/pages/docs.md', '---\ntitle: Docs\n---\nx')
    await fixture.write('content/pages/intro.md', '---\ntitle: Intro\nparent: docs\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()

    expect(result.diagnostics).toEqual([])
    const intro = await readFile(join(fixture.dir, '.contentmap/pages/intro.js'), 'utf8')
    expect(intro).toContain('parent: "docs"')
    expect(intro).toContain('parentTitle: "Docs"')
  })

  fixtureTest('a missing page of its own collection is still an error', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', `${head}${PAGES}`)
    await fixture.write('content/pages/docs.md', '---\ntitle: Docs\n---\nx')
    await fixture.write('content/pages/intro.md', '---\ntitle: Intro\nparent: dosc\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()

    const d = result.diagnostics.find(x => x.code === 'CM_TRANSFORM')
    expect(d?.file).toBe('intro.md')
    expect(d?.hint).toBe('Did you mean "docs"?')
  })

  fixtureTest('editing the page it embeds rebuilds it', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', `${head}${PAGES}`)
    await fixture.write('content/pages/docs.md', '---\ntitle: Docs\n---\nx')
    await fixture.write('content/pages/intro.md', '---\ntitle: Intro\nparent: docs\n---\nx')
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()

    await new Promise(r => setTimeout(r, 10))
    await writeFile(join(fixture.dir, 'content/pages/docs.md'), '---\ntitle: Handbook\n---\nx')
    await builder.build()

    const intro = await readFile(join(fixture.dir, '.contentmap/pages/intro.js'), 'utf8')
    expect(intro).toContain('parentTitle: "Handbook"')
  })

  fixtureTest('asking for its own collection points at siblings()', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}
const posts = defineCollection({
  name: 'posts', directory: 'content/posts', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ title: doc.title, n: (await ctx.documents(posts)).length })
})
export default defineConfig({ collections: { posts } })`
    )
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()
    const d = result.diagnostics.find(x => x.code === 'CM_TRANSFORM')
    expect(d?.file).toBe('a.md')
    expect(d?.message).toMatch(/cannot read itself/)
    expect(d?.hint).toMatch(/siblings\(\)/)
  })
})

describe('reference() dependency scope', () => {
  fixtureTest(
    'does not rebuild referrers when only the target content changes',
    async ({ fixture }) => {
      // reference() keeps an id, not content, so it depends on the target
      // existing. Tracking content here would rebuild every referrer on any edit
      // to the target, which is the cost reference() exists to avoid.
      await fixture.write(
        'contentmap.config.ts',
        `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, at: Date.now(), authorId: await ctx.reference(authors, "jane") })')}\nexport default defineConfig({ collections: { authors, posts } })`
      )
      await seed(fixture)

      const builder = createBuilder({ root: fixture.dir })
      await builder.build()
      const first = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')

      await new Promise(r => setTimeout(r, 10))
      await writeFile(join(fixture.dir, 'content/authors/jane.yaml'), 'name: Jane Renamed')
      await builder.build()
      const second = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')

      expect(second).toBe(first)
    }
  )

  fixtureTest('reuses a referrer when nothing it depends on changed', async ({ fixture }) => {
    // The test above could not see this: the referrer was processed again on
    // every build, and only the write of its unchanged output was skipped.
    await fixture.write(
      'contentmap.config.ts',
      `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, authorId: await ctx.reference(authors, "jane") })')}\nexport default defineConfig({ collections: { authors, posts } })`
    )
    await seed(fixture)
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    expect((await builder.build()).cacheHits).toBe(3)
    await fixture.write('content/authors/jane.yaml', 'name: Jane Renamed')
    // Bob and the post; Jane is the one that changed.
    expect((await builder.build()).cacheHits).toBe(2)
  })

  fixtureTest(
    'a reference() does not hide a resolve() of the same document',
    async ({ fixture }) => {
      for (const calls of [
        'const p = await ctx.resolve(ref, id); await ctx.reference(ref, id)',
        'await ctx.reference(ref, id); const p = await ctx.resolve(ref, id)'
      ]) {
        await fixture.write(
          'contentmap.config.ts',
          `${head}${AUTHORS}${POSTS(`async (doc, ctx) => {
  if (doc.title === 'Parent') return { title: doc.title }
  const embed = async (ref, id, field) => { ${calls}; return p[field] }
  return {
    title: doc.title,
    author: await embed('authors', 'jane', 'name'),
    parent: await embed('posts', 'parent', 'title')
  }
}`)}\nexport default defineConfig({ collections: { authors, posts } })`
        )
        await seed(fixture)
        await fixture.write('content/posts/parent.md', '---\ntitle: Parent\n---\nx')
        const builder = createBuilder({ root: fixture.dir })
        expect((await builder.build()).errors).toBe(0)
        await fixture.write('content/authors/jane.yaml', 'name: Jane Renamed')
        await builder.build()
        expect(builder.documentsOf('posts').find(d => d._meta.id === 'a')).toMatchObject({
          author: 'Jane Renamed',
          parent: 'Parent'
        })
      }
    }
  )

  fixtureTest('rebuilds when a document it went on without appears', async ({ fixture }) => {
    // Only what was found was recorded, so a transform that catches the error
    // and shows a fallback kept the fallback after the author was added.
    await fixture.write(
      'contentmap.config.ts',
      `${head}
const authors = defineCollection({
  directory: 'authors', include: '*.yaml', schema: z.object({ name: z.string() })
})
const posts = defineCollection({
  directory: 'posts', include: '*.md', schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({
    title: doc.title,
    by: await ctx.resolve('authors', 'jane').then(a => a.name, () => 'Guest'),
    next: await ctx.resolve('posts', 'b').then(p => p.title, () => 'The end')
  })
})
export default defineConfig({ collections: { authors, posts } })`
    )
    await fixture.write('authors/zoe.yaml', 'name: Zoe')
    await fixture.write('posts/a.md', '---\ntitle: A\n---\n')
    const builder = createBuilder({ root: fixture.dir })
    const first = () => builder.documentsOf('posts').find(d => d._meta.id === 'a')

    await builder.build()
    expect(first()).toMatchObject({ by: 'Guest', next: 'The end' })
    expect((await builder.build()).cacheHits).toBe(2)

    await fixture.write('authors/jane.yaml', 'name: Jane')
    await builder.build()
    expect(first()).toMatchObject({ by: 'Jane', next: 'The end' })
    expect(await fixture.read('.contentmap/posts/a.js')).toContain('Jane')

    await fixture.write('posts/b.md', '---\ntitle: B\n---\n')
    await builder.build()
    expect(first()).toMatchObject({ by: 'Jane', next: 'B' })
  })

  fixtureTest('still rebuilds when the referenced document disappears', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${head}${AUTHORS}${POSTS('async (doc, ctx) => ({ title: doc.title, authorId: await ctx.reference(authors, "jane") })')}\nexport default defineConfig({ collections: { authors, posts } })`
    )
    await seed(fixture)
    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).errors).toBe(0)

    await rm(join(fixture.dir, 'content/authors/jane.yaml'))
    const second = await builder.build()
    expect(second.errors).toBeGreaterThan(0)
    expect(second.diagnostics.some(d => d.message.includes('not found'))).toBe(true)
  })
})

describe('error fidelity', () => {
  fixtureTest('resolveMany does not repackage a structural failure', async ({ fixture }) => {
    // A cycle surfacing through resolveMany must stay a cycle, not be reported
    // as a missing id.
    await fixture.write(
      'contentmap.config.ts',
      `${head}
const a = defineCollection({
  name: 'a', directory: 'content/a', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ title: doc.title, x: await ctx.resolveMany(b, ['y']) })
})
const b = defineCollection({
  name: 'b', directory: 'content/b', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ title: doc.title, x: await ctx.resolveMany(a, ['x']) })
})
export default defineConfig({ collections: { a, b } })`
    )
    await fixture.write('content/a/x.md', '---\ntitle: X\n---\nx')
    await fixture.write('content/b/y.md', '---\ntitle: Y\n---\ny')

    await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(/Reference cycle/)
  })
})

describe('a rename without an edit', () => {
  fixtureTest('documents() sees the new id', async ({ fixture }) => {
    // What a document read was compared by content, so in a dev session a page
    // that lists the collection kept linking the old id.
    await fixture.write(
      'contentmap.config.ts',
      `${head}
const posts = defineCollection({ directory: 'posts', include: '**/*.md', schema: z.object({ title: z.string() }) })
const pages = defineCollection({ directory: 'pages', include: '*.md', schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ ...doc, all: (await ctx.documents(posts)).map(p => p._meta.id + ':' + p._meta.filePath) }) })
export default defineConfig({ collections: { posts, pages } })`
    )
    await fixture.write('posts/a.md', '---\ntitle: A\n---\n')
    await fixture.write('pages/home.md', '---\ntitle: H\n---\n')
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    expect(builder.documentsOf('pages')[0]?.['all']).toEqual(['a:a.md'])
    await rename(join(fixture.dir, 'posts/a.md'), join(fixture.dir, 'posts/b.md'))
    await builder.build()
    expect(builder.documentsOf('pages')[0]?.['all']).toEqual(['b:b.md'])
  })
  fixtureTest('moving a.md to a/index.md rewrites its _meta', async ({ fixture }) => {
    // Same id, same module, same content, so the module was left as it was.
    await fixture.write(
      'contentmap.config.ts',
      `${head}
const posts = defineCollection({ directory: 'posts', include: '**/*.md', schema: z.object({ title: z.string() }) })
export default defineConfig({ collections: { posts } })`
    )
    await fixture.write('posts/a.md', '---\ntitle: A\n---\n')
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    await mkdir(join(fixture.dir, 'posts/a'))
    await rename(join(fixture.dir, 'posts/a.md'), join(fixture.dir, 'posts/a/index.md'))
    await builder.build()
    const { posts } = await importGenerated(fixture)
    expect(posts.all()[0]._meta.filePath).toBe('a/index.md')
    expect((await posts.load('a'))._meta).toMatchObject({
      filePath: 'a/index.md',
      fileName: 'index.md',
      directory: 'a'
    })
  })
})
