import { describe, expect, it } from 'vitest'
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBuilder } from '../src/builder.ts'
import { moduleNameFor } from '../src/write/serialize.ts'
import { fixtureTest, importGenerated } from './helpers.ts'

const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href
const MARKDOWN_SRC = pathToFileURL(resolve(import.meta.dirname, '../../markdown/src/index.ts')).href
const config = (body: string): string =>
  `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}\n` +
  `import { z } from 'zod'\n\n${body}\n`

const POSTS = (extra = '') => `
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',${extra}
  schema: z.object({ title: z.string().max(20), content: z.string() })
})
export default defineConfig({ collections: { posts } })`

describe('incremental correctness', () => {
  fixtureTest(
    'does not resurrect a stale document when an edit breaks validation',
    async ({ fixture }) => {
      await fixture.write('contentmap.config.ts', config(POSTS()))
      await fixture.write('content/a.md', '---\ntitle: Good\n---\nbody')
      const builder = createBuilder({ root: fixture.dir, onValidationError: 'skip' })

      const first = await builder.build()
      expect(first.documents).toBe(1)
      expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain('Good')

      // Same path, now invalid. The document must disappear — not silently fall
      // back to the previously cached version.
      await new Promise(r => setTimeout(r, 10))
      await writeFile(
        join(fixture.dir, 'content/a.md'),
        '---\ntitle: This title is far too long to pass\n---\nbody'
      )
      const second = await builder.build()
      expect(second.documents).toBe(0)
      const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
      expect(index).not.toContain('Good')
    }
  )

  fixtureTest(
    'drops documents whose file was deleted, and removes the module',
    async ({ fixture }) => {
      await fixture.write('contentmap.config.ts', config(POSTS()))
      await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
      await fixture.write('content/b.md', '---\ntitle: B\n---\nx')
      const builder = createBuilder({ root: fixture.dir })
      expect((await builder.build()).documents).toBe(2)

      await rm(join(fixture.dir, 'content/b.md'))
      const second = await builder.build()
      expect(second.documents).toBe(1)
      // Orphaned module files bloat deploys and confuse anyone reading dist.
      await expect(stat(join(fixture.dir, '.contentmap/posts/b.js'))).rejects.toThrow()
      await expect(stat(join(fixture.dir, '.contentmap/posts/a.js'))).resolves.toBeTruthy()
    }
  )

  fixtureTest('detects duplicate document ids instead of overwriting', async ({ fixture }) => {
    // `a.md` and `a/index.md` both resolve to the id "a".
    await fixture.write('contentmap.config.ts', config(POSTS()))
    await fixture.write('content/a.md', '---\ntitle: Flat\n---\nx')
    await fixture.write('content/a/index.md', '---\ntitle: Nested\n---\nx')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics.some(d => d.code === 'CM_DUPLICATE_ID')).toBe(true)
    expect(result.errors).toBeGreaterThan(0)
  })
})

describe('severity policy', () => {
  const invalid = '---\ntitle: This title is far too long to pass\n---\nx'

  fixtureTest("'skip' drops the document but does not fail the build", async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS()))
    await fixture.write('content/bad.md', invalid)
    await fixture.write('content/ok.md', '---\ntitle: OK\n---\nx')
    const r = await createBuilder({ root: fixture.dir, onValidationError: 'skip' }).build()
    expect(r.errors).toBe(0)
    expect(r.warnings).toBeGreaterThan(0)
    expect(r.documents).toBe(1)
  })

  fixtureTest("'ignore' is silent and drops the document", async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS()))
    await fixture.write('content/bad.md', invalid)
    const r = await createBuilder({ root: fixture.dir, onValidationError: 'ignore' }).build()
    expect(r.errors).toBe(0)
    expect(r.diagnostics.filter(d => d.code === 'CM_VALIDATION')).toHaveLength(0)
    expect(r.documents).toBe(0)
  })
})

describe('a schema that throws', () => {
  const LINKS = `
const links = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), url: z.string().transform(s => new URL(s).href) })
})
export default defineConfig({ collections: { links } })`

  fixtureTest('fails the one document, and names it', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(LINKS))
    await fixture.write('content/good.md', '---\ntitle: Good\nurl: https://x.dev\n---\n')
    await fixture.write('content/bad.md', '---\ntitle: Bad\nurl: nope\n---\n')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.documents).toBe(1)
    expect(result.diagnostics).toMatchObject([
      { code: 'CM_VALIDATION', severity: 'error', file: 'bad.md', documentId: 'bad' }
    ])
    // Deno's message goes on to quote the URL.
    expect(result.diagnostics[0]?.message).toMatch(/^The schema threw: Invalid URL/)
  })

  fixtureTest('fails that document when it is async as well', async ({ fixture }) => {
    // zod tried without waiting first and dropped that promise. When it
    // rejected, Node ended the process with an error that named no file.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const links = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({
    title: z.string().transform(async title => {
      globalThis.asked = (globalThis.asked ?? 0) + 1
      if (title === 'Bad') throw new Error('no such page')
      return title
    })
  })
})
export default defineConfig({ collections: { links } })`)
    )
    await fixture.write('content/good.md', '---\ntitle: Good\n---\n')
    await fixture.write('content/bad.md', '---\ntitle: Bad\n---\n')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.documents).toBe(1)
    expect(result.diagnostics).toMatchObject([
      { code: 'CM_VALIDATION', file: 'bad.md', message: 'The schema threw: no such page' }
    ])
    // Once for each document: a transform may well fetch something.
    const { asked } = globalThis as { asked?: number }
    delete (globalThis as { asked?: number }).asked
    expect(asked).toBe(2)
  })

  fixtureTest('follows onValidationError, as any invalid document does', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(LINKS))
    await fixture.write('content/bad.md', '---\ntitle: Bad\nurl: nope\n---\n')
    const result = await createBuilder({ root: fixture.dir, onValidationError: 'skip' }).build()
    expect([result.errors, result.warnings, result.documents]).toEqual([0, 1, 0])
  })
})

describe('a document that cannot be written as JavaScript', () => {
  const NOTES = (options: string, body: string) => `
const notes = defineCollection({
  directory: 'content', include: '**/*.md', ${options}
  schema: z.object({ title: z.string() }),
  transform: doc => ({ title: doc.title, body: ${body} })
})
export default defineConfig({ collections: { notes } })`

  fixtureTest('is reported when only a heavy field is at fault', async ({ fixture }) => {
    // `body` is heavy, so it is not in the index row, whose serialization was
    // the only one that was checked: the build died naming no document.
    await fixture.write(
      'contentmap.config.ts',
      config(NOTES('', "doc.title === 'Bad' ? { render: () => 1 } : 'text'"))
    )
    await fixture.write('content/good.md', '---\ntitle: Good\n---\n')
    await fixture.write('content/bad.md', '---\ntitle: Fine\n---\n')
    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).errors).toBe(0)

    await fixture.write('content/bad.md', '---\ntitle: Bad\n---\n')
    // Twice: the second build reuses the document, and has to say so again.
    for (let i = 0; i < 2; i++) {
      const result = await builder.build()
      expect(result.diagnostics).toMatchObject([
        { code: 'CM_SERIALIZE', file: 'bad.md', documentId: 'bad', field: 'body.render' }
      ])
      // Gone from the index too, not listed there without a module.
      expect(await readdir(join(fixture.dir, '.contentmap/notes'))).toEqual(['good.js', 'index.js'])
      expect((await importGenerated(fixture))['notes'].ids()).toEqual(['good'])
    }
  })

  fixtureTest('is reported when it is a `single` collection', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(NOTES('single: true,', '() => 1')))
    await fixture.write('content/site.md', '---\ntitle: Site\n---\n')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics).toMatchObject([{ code: 'CM_SERIALIZE', file: 'site.md' }])
  })
})

describe('unknown fields', () => {
  fixtureTest('reports a frontmatter key the schema discarded', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS()))
    await fixture.write('content/a.md', '---\ntitle: A\ncatgeory: news\n---\nx')
    const r = await createBuilder({ root: fixture.dir }).build()
    const d = r.diagnostics.find(x => x.code === 'CM_UNKNOWN_FIELD')
    expect(d?.field).toBe('catgeory')
    expect(d?.severity).toBe('warning')
    expect(r.documents).toBe(1)
  })

  fixtureTest('never flags the injected body field', async ({ fixture }) => {
    // A schema that does not declare `content` still gets a body injected; that
    // is our doing, so it must not be blamed on the author.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { posts } })`)
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody text')
    const r = await createBuilder({ root: fixture.dir }).build()
    expect(r.diagnostics.filter(d => d.code === 'CM_UNKNOWN_FIELD')).toHaveLength(0)
  })
})

describe('emission modes', () => {
  fixtureTest('bundle mode still constructs a Query, not a bare array', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS()))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody A')
    const r = await createBuilder({ root: fixture.dir, format: 'bundle' }).build()
    expect(r.errors).toBe(0)

    // The emitted .d.ts declares Query for every collection, so bundle output
    // must not hand back a bare array. Assert on the emitted source rather than
    // importing it: the module resolves `contentmap/runtime` from the consuming
    // app, which a temp fixture has no node_modules for.
    const source = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(source).toContain("import { collection } from 'contentmap/runtime'")
    expect(source).toContain('= collection(index, modules)')
    // Documents are inlined, so the index carries bodies and modules is empty.
    expect(source).toContain('body A')
    expect(source).toMatch(/const modules = \{\s*\}/)
  })

  fixtureTest('single collections emit a scalar', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const site = defineCollection({
  name: 'site', directory: 'content', include: 'site.yaml', single: true,
  schema: z.object({ name: z.string() })
})
export default defineConfig({ collections: { site } })`)
    )
    await fixture.write('content/site.yaml', 'name: My Site')
    const r = await createBuilder({ root: fixture.dir }).build()
    expect(r.errors).toBe(0)

    // A singleton emits a plain object and imports nothing.
    const source = await readFile(join(fixture.dir, '.contentmap/site/index.js'), 'utf8')
    expect(source).not.toContain('contentmap/runtime')
    expect(source).toContain('export const site = {')
    expect(source).toContain('"My Site"')
    const dts = await readFile(join(fixture.dir, '.contentmap/index.d.ts'), 'utf8')
    expect(dts).toContain('export declare const site: Site')
    expect(dts).not.toContain('Query<Site')
  })

  fixtureTest('types a collection by its config key when its name differs', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const posts = defineCollection({
  name: 'articles', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { blog: posts } })`)
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
    const r = await createBuilder({ root: fixture.dir }).build()
    expect(r.errors).toBe(0)

    // The declaration looks the definition up in the config, where it lives
    // under `blog`. Emitting the name, "articles", indexed a key that does
    // not exist, and every type for the collection came out `never`.
    // verify:types compiles this against the built package.
    const dts = await readFile(join(fixture.dir, '.contentmap/index.d.ts'), 'utf8')
    expect(dts).toContain('export type Article = InferDoc<typeof __config, "blog">')
    expect(dts).toContain('export type ArticleIndex = InferIndex<typeof __config, "blog">')
    // The export is still the name, matching the module that defines it.
    expect(dts).toContain('export declare const articles: Query<Article, keyof ArticleIndex>')
    expect(dts).not.toContain('"articles"')
  })

  fixtureTest('types the rows of a bundle collection as whole documents', async ({ fixture }) => {
    // `bundle` writes every document whole into the index, so a row carries
    // all of `_meta` and every field, whatever `index` and `heavy` say. The
    // declaration typed it as a `modules` row, so reading `row._meta.fileName`
    // or a field outside `index` stopped compiling though the value is there.
    // The format is per collection: the global one, or the collection's own.
    // verify:types compiles a mixed config against the built package.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const files = { directory: 'content', include: '**/*.md' } as const
const schema = z.object({ title: z.string(), tag: z.string(), content: z.string() })
export default defineConfig({ collections: {
  posts: defineCollection({ ...files, schema }),
  cards: defineCollection({ ...files, schema, index: ['title'], format: 'bundle' }),
  notes: defineCollection({ ...files, schema, format: 'modules' })
} })`)
    )
    await fixture.write('content/a.md', '---\ntitle: A\ntag: news\n---\nbody A')
    const dts = () => readFile(join(fixture.dir, '.contentmap/index.d.ts'), 'utf8')

    expect((await createBuilder({ root: fixture.dir }).build()).errors).toBe(0)
    let types = await dts()
    expect(types).toContain('export type CardIndex = Card\n')
    expect(types).toContain(
      "export declare const cards: Query<Card, keyof Card, keyof Card, Card['_meta']>"
    )
    expect(types).toContain('export declare const posts: Query<Post, keyof PostIndex>')
    expect(types).toContain('export declare const notes: Query<Note, keyof NoteIndex>')
    // The rows really are whole documents, which is what the type now says.
    const cards = await readFile(join(fixture.dir, '.contentmap/cards/index.js'), 'utf8')
    expect(cards).toContain('tag: "news"')
    expect(cards).toContain('fileName: "a.md"')

    // A global `bundle` (here from --format) reaches every collection that
    // does not set its own format.
    expect((await createBuilder({ root: fixture.dir, format: 'bundle' }).build()).errors).toBe(0)
    types = await dts()
    expect(types).toContain(
      "export declare const posts: Query<Post, keyof Post, keyof Post, Post['_meta']>"
    )
    expect(types).toContain('export declare const notes: Query<Note, keyof NoteIndex>')
  })

  fixtureTest('a single collection matching several files is an error', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const site = defineCollection({
  name: 'site', directory: 'content', include: '*.yaml', single: true,
  schema: z.object({ name: z.string() })
})
export default defineConfig({ collections: { site } })`)
    )
    await fixture.write('content/a.yaml', 'name: A')
    await fixture.write('content/b.yaml', 'name: B')
    const r = await createBuilder({ root: fixture.dir }).build()
    expect(r.diagnostics.some(d => d.code === 'CM_SINGLETON')).toBe(true)
  })

  fixtureTest('sort reorders emitted documents', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), order: z.number(), content: z.string() }),
  sort: (a, b) => b.order - a.order
})
export default defineConfig({ collections: { posts } })`)
    )
    await fixture.write('content/a.md', '---\ntitle: A\norder: 1\n---\nx')
    await fixture.write('content/b.md', '---\ntitle: B\norder: 2\n---\nx')
    const r = await createBuilder({ root: fixture.dir }).build()
    expect(r.errors).toBe(0)
    const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(index.indexOf('"B"')).toBeLessThan(index.indexOf('"A"'))
  })
})

describe('a collection that is renamed', () => {
  fixtureTest('takes its old output with it, and nothing else', async ({ fixture }) => {
    const named = (name: string) =>
      config(`
const ${name} = defineCollection({
  directory: 'content', include: '**/*.md', schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => (await ctx.emitFile('a.txt', 'x'), doc)
})
export default defineConfig({ collections: { ${name} } })`)
    const output = async () => (await readdir(join(fixture.dir, '.contentmap'))).sort()
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    await fixture.write('contentmap.config.ts', named('posts'))
    await createBuilder({ root: fixture.dir }).build()
    // Not ours: no index.js that a build wrote.
    await fixture.write('.contentmap/mine/index.js', 'export default 1\n')
    expect(await output()).toContain('posts')

    await fixture.write('contentmap.config.ts', named('articles'))
    // `check` writes nothing, so it removes nothing.
    await createBuilder({ root: fixture.dir, dryRun: true }).build()
    expect(await output()).toContain('posts')
    await createBuilder({ root: fixture.dir }).build()
    expect(await output()).toEqual([
      '.cache',
      'articles',
      'files',
      'index.d.ts',
      'index.js',
      'json-schema',
      'mine',
      'package.json'
    ])

    // Differing in case alone, it is the same folder on macOS and Windows.
    await fixture.write('contentmap.config.ts', named('Articles'))
    await createBuilder({ root: fixture.dir }).build()
    expect((await importGenerated(fixture))['Articles'].ids()).toEqual(['a'])

    // A file of the user's keeps the folder, but not the modules in it.
    await fixture.write('.contentmap/Articles/notes.txt', 'mine')
    await fixture.write('contentmap.config.ts', named('pages'))
    await createBuilder({ root: fixture.dir }).build()
    expect(await readdir(join(fixture.dir, '.contentmap/Articles'))).toEqual(['notes.txt'])
  })
})

describe('check / dry run', () => {
  fixtureTest('validates without writing anything', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS()))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
    const r = await createBuilder({ root: fixture.dir, dryRun: true }).build()
    expect(r.errors).toBe(0)
    expect(r.documents).toBe(1)
    await expect(stat(join(fixture.dir, '.contentmap'))).rejects.toThrow()
  })

  fixtureTest('still reports validation errors in dry run', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS()))
    await fixture.write('content/bad.md', '---\ntitle: This title is far too long to pass\n---\nx')
    const r = await createBuilder({ root: fixture.dir, dryRun: true }).build()
    expect(r.errors).toBeGreaterThan(0)
  })
})

describe('config guards', () => {
  const bad =
    (body: string) =>
    async ({
      fixture
    }: {
      fixture: { dir: string; write: (p: string, c: string) => Promise<string> }
    }) => {
      await fixture.write('contentmap.config.ts', config(body))
      return createBuilder({ root: fixture.dir }).build()
    }

  fixtureTest('rejects two collections with the same name', async ({ fixture }) => {
    await expect(
      bad(`
const one = defineCollection({ name: 'posts', directory: 'content', include: '*.md', schema: z.object({ t: z.string() }) })
const two = defineCollection({ name: 'posts', directory: 'other', include: '*.md', schema: z.object({ t: z.string() }) })
export default defineConfig({ collections: { one, two } })`)({ fixture })
    ).rejects.toThrow(/both named "posts"/)
  })

  fixtureTest('rejects a reserved collection name', async ({ fixture }) => {
    await expect(
      bad(`
const a = defineCollection({ name: 'default', directory: 'content', include: '*.md', schema: z.object({ t: z.string() }) })
export default defineConfig({ collections: { a } })`)({ fixture })
    ).rejects.toThrow(/reserved/)
  })

  fixtureTest('rejects every word no module can export by that name', async ({ fixture }) => {
    for (const name of ['case', 'enum', 'eval', 'interface', 'package', 'this', 'yield']) {
      await expect(
        bad(`
const a = defineCollection({ directory: 'content', include: '*.md', schema: z.object({ t: z.string() }) })
export default defineConfig({ collections: { ${name}: a } })`)({ fixture })
      ).rejects.toThrow(`"${name}" is reserved`)
    }
  })

  fixtureTest('rejects an unknown parser, naming the collection', async ({ fixture }) => {
    await expect(
      bad(`
const a = defineCollection({ directory: 'content', include: '*.md', parser: 'frontmater', schema: z.object({ t: z.string() }) })
export default defineConfig({ collections: { a } })`)({ fixture })
    ).rejects.toMatchObject({
      name: 'ConfigError',
      message: 'Collection "a" uses an unknown parser "frontmater"',
      hint: 'Did you mean "frontmatter"?'
    })
  })

  fixtureTest('rejects a field listed in both index and heavy', async ({ fixture }) => {
    await expect(
      bad(`
const a = defineCollection({ name: 'a', directory: 'content', include: '*.md',
  index: ['body'], heavy: ['body'], schema: z.object({ t: z.string() }) })
export default defineConfig({ collections: { a } })`)({ fixture })
    ).rejects.toThrow(/both `index` and `heavy`/)
  })

  fixtureTest(
    "rejects output.types: 'explicit' rather than silently ignoring it",
    async ({ fixture }) => {
      await expect(
        bad(`
const a = defineCollection({ name: 'a', directory: 'content', include: '*.md', schema: z.object({ t: z.string() }) })
export default defineConfig({ collections: { a }, output: { types: 'explicit' } })`)({ fixture })
      ).rejects.toThrow(/not implemented/)
    }
  )
})

describe('transform context', () => {
  const withRenderer = (extra: string) =>
    `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}\n` +
    `import { markdown } from ${JSON.stringify(MARKDOWN_SRC)}\n` +
    `import { z } from 'zod'\n\n${extra}\n`

  fixtureTest('gives the transform the body even when the schema drops it', async ({ fixture }) => {
    // Most schemas do NOT declare `content` — the body is reached through
    // ctx.markdown(). Reading it back out of the validated document meant the
    // validator had already stripped it, so ctx.body was empty, markdown()
    // returned "" and readingTime() reported 0 words. Silently, exit 0.
    await fixture.write(
      'contentmap.config.ts',
      withRenderer(`
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({
    title: doc.title,
    bodyLength: ctx.body.length,
    html: await ctx.markdown(),
    words: (await ctx.readingTime()).words
  })
})
export default defineConfig({ collections: { posts }, renderer: markdown() })`)
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\n\nOne two three four five.')

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)

    const source = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(source).toContain('bodyLength: 24')
    expect(source).toContain('words: 5')
    expect(source).toContain('<p>One two three four five.</p>')
  })

  fixtureTest(
    'reports an unserializable transform result against its file',
    async ({ fixture }) => {
      await fixture.write(
        'contentmap.config.ts',
        withRenderer(`
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: (doc) => ({ title: doc.title, render: () => 'nope' })
})
export default defineConfig({ collections: { posts }, renderer: markdown() })`)
      )
      await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')

      const result = await createBuilder({ root: fixture.dir }).build()
      expect(result.errors).toBeGreaterThan(0)
      const d = result.diagnostics.find(x => x.code === 'CM_SERIALIZE')
      expect(d?.file).toBe('a.md')
      expect(d?.message).toMatch(/function/i)
    }
  )
})

describe('ids in a data file', () => {
  fixtureTest('a list of one is numbered like any other list', async ({ fixture }) => {
    // It took the file's own id, so adding a second author renamed the first
    // from `authors` to `authors[0]` and broke every reference to it.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const authors = defineCollection({
  directory: 'data', include: '*.yaml', schema: z.object({ name: z.string() })
})
export default defineConfig({ collections: { authors } })`)
    )
    const ids = async () => {
      const builder = createBuilder({ root: fixture.dir })
      expect((await builder.build()).errors).toBe(0)
      return builder.documentsOf('authors').map(d => d._meta.id)
    }
    await fixture.write('data/one.yaml', 'name: On its own')
    await fixture.write('data/team.yaml', '- name: Ada')
    expect(await ids()).toEqual(['one', 'team[0]'])
    await fixture.write('data/team.yaml', '- name: Ada\n- name: Grace')
    expect(await ids()).toEqual(['one', 'team[0]', 'team[1]'])
  })
})

describe('ctx.emitFile()', () => {
  fixtureTest('refuses a name that escapes the output directory', async ({ fixture }) => {
    // The name was joined onto `<out>/files` unchecked, so `../../../x` wrote
    // wherever it pointed: outside the output, outside the project.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ ...doc, file: await ctx.emitFile('../../escaped.txt', 'x') })
})
export default defineConfig({ collections: { posts } })`)
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')

    const result = await createBuilder({ root: fixture.dir }).build()

    expect(result.errors).toBe(1)
    const d = result.diagnostics.find(x => x.code === 'CM_TRANSFORM')
    expect(d?.file).toBe('a.md')
    expect(d?.message).toMatch(/outside the output directory/)
    await expect(stat(join(fixture.dir, 'escaped.txt'))).rejects.toThrow()
  })

  fixtureTest('warns when two documents write one name', async ({ fixture }) => {
    // Whichever was built last won, and that can change from build to build.
    const emitting = (name: string, content: string) =>
      config(
        POSTS(`transform: async (doc, ctx) => {
          await ctx.emitFile(${name}, ${content})
          return { title: doc.title }
        },`)
      )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
    await fixture.write('content/b.md', '---\ntitle: B\n---\nx')
    const warnings = async (name: string, content: string) => {
      await fixture.write('contentmap.config.ts', emitting(name, content))
      const builder = createBuilder({ root: fixture.dir })
      const out: string[] = []
      builder.on(e => void (e.type === 'log' && e.level === 'warn' && out.push(e.message)))
      expect((await builder.build()).errors).toBe(0)
      return out
    }
    expect(await warnings(`'card.txt'`, 'doc.title')).toEqual([
      expect.stringMatching(
        /ctx\.emitFile\("card\.txt"\) is written by both "[ab]" in posts and "[ab]" in posts/
      )
    ])
    // The same content twice is one file, and an id in the name makes two.
    expect(await warnings(`'card.txt'`, `'same'`)).toEqual([])
    expect(await warnings('ctx.meta.id', 'doc.title')).toEqual([])
  })

  fixtureTest('still writes nested names inside it', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ ...doc, file: await ctx.emitFile('og/a.txt', 'x') })
})
export default defineConfig({ collections: { posts } })`)
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')

    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).errors).toBe(0)
    await expect(readFile(join(fixture.dir, '.contentmap/files/og/a.txt'), 'utf8')).resolves.toBe(
      'x'
    )
    // Stored in the document here, as people do. It was absolute, so the
    // output named a directory of the machine that built it.
    expect(builder.documentsOf('posts')[0]?.['file']).toBe('.contentmap/files/og/a.txt')
  })
})

describe('clean runs once per builder', () => {
  fixtureTest('a rebuild keeps files emitted by unchanged documents', async ({ fixture }) => {
    // `output.clean` ran before every build. A watch rebuild then reused the
    // unchanged documents, whose transforms never ran again to re-emit their
    // files, so every `ctx.emitFile()` output but the edited one vanished.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ ...doc, file: await ctx.emitFile(doc.title + '.txt', doc.title) })
})
export default defineConfig({ collections: { posts }, output: { clean: true } })`)
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
    await fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()

    await fixture.write('content/b.md', '---\ntitle: B\n---\nedited')
    const second = await builder.build()

    expect(second.cacheHits).toBe(1)
    await expect(readFile(join(fixture.dir, '.contentmap/files/A.txt'), 'utf8')).resolves.toBe('A')
  })
})

describe('large corpora', () => {
  fixtureTest(
    'a data file with 200k records builds',
    async ({ fixture }) => {
      // The fresh documents were appended with `entries.push(...fresh)`, one
      // argument each, which overflows the stack past ~125k documents.
      await fixture.write(
        'contentmap.config.ts',
        config(`
const rows = defineCollection({
  name: 'rows', directory: 'data', include: '*.json', format: 'bundle',
  schema: { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } }
})
export default defineConfig({ collections: { rows } })`)
      )
      await fixture.write(
        'data/rows.json',
        JSON.stringify(Array.from({ length: 200_000 }, (_, n) => ({ n })))
      )

      const result = await createBuilder({ root: fixture.dir }).build()

      expect(result.diagnostics).toEqual([])
      expect(result.documents).toBe(200_000)
    },
    60_000
  )

  fixtureTest(
    'ctx.documents() of a 200k-document collection works, and again incrementally',
    async ({ fixture }) => {
      // The dependency digest of documents() was `cacheKey(...emitKeys)`, one
      // argument per document, so past ~125k the transform asking for them
      // failed with "Maximum call stack size exceeded".
      await fixture.write(
        'contentmap.config.ts',
        config(`
const schema = { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } }
const rows = defineCollection({ name: 'rows', directory: 'data', include: '*.json', format: 'bundle', schema })
const summary = defineCollection({
  name: 'summary', directory: 'one', include: '*.json', schema,
  transform: async (doc, ctx) => ({ ...doc, count: (await ctx.documents('rows')).length })
})
export default defineConfig({ collections: { rows, summary } })`)
      )
      await fixture.write(
        'data/rows.json',
        JSON.stringify(Array.from({ length: 200_000 }, (_, n) => ({ n })))
      )
      await fixture.write('one/a.json', '{ "title": "all" }')

      const builder = createBuilder({ root: fixture.dir })
      const first = await builder.build()
      expect(first.diagnostics).toEqual([])
      expect(await readFile(join(fixture.dir, '.contentmap/summary/a.js'), 'utf8')).toContain(
        'count: 200000'
      )
      // The reuse check digests the same list.
      const second = await builder.build()
      expect(second.diagnostics).toEqual([])
    },
    120_000
  )
})

describe('a schema that does not produce an object', () => {
  const TITLES = (transform: string) => `
const titles = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() }).transform(d => d.title)${transform}
})
export default defineConfig({ collections: { titles } })`

  fixtureTest('is an error, not a document of characters', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(TITLES('')))
    await fixture.write('content/a.md', '---\ntitle: abc\n---\n')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.documents).toBe(0)
    expect(result.diagnostics).toMatchObject([
      {
        code: 'CM_VALIDATION',
        file: 'a.md',
        message: 'the schema must produce an object, got string'
      }
    ])
  })

  fixtureTest('is fine when the transform makes one', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(TITLES(', transform: title => ({ title, length: title.length })'))
    )
    await fixture.write('content/a.md', '---\ntitle: abc\n---\n')
    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).errors).toBe(0)
    expect(builder.documentsOf('titles')).toMatchObject([{ title: 'abc', length: 3 }])
  })
})

describe('parsers', () => {
  fixtureTest('a date in TOML is one instant everywhere', async ({ fixture }) => {
    // It prints itself as it was written, so the module said
    // `new Date("2026-01-02T03:04:05.000")`, which each time zone reads
    // differently, and `new Date("07:32:00.000")`, which is no date.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const posts = defineCollection({
  directory: 'content', include: '*.md',
  schema: z.object({ local: z.date(), day: z.date(), time: z.date(), zoned: z.date() }),
  transform: async (post, ctx) => ({ ...post, cached: await ctx.cache('date', () => post.local) })
})
export default defineConfig({ collections: { posts } })`)
    )
    await fixture.write(
      'content/a.md',
      '+++\nlocal = 2026-01-02T03:04:05\nday = 2026-01-02\ntime = 07:32:00\nzoned = 2026-01-02T03:04:05+02:00\n+++\n'
    )
    expect((await createBuilder({ root: fixture.dir }).build()).errors).toBe(0)
    const written = await fixture.read('.contentmap/posts/a.js')
    expect(written).toContain('local: new Date("2026-01-02T03:04:05.000Z")')
    expect(written).toContain('day: new Date("2026-01-02T00:00:00.000Z")')
    expect(written).toContain('time: new Date("0000-01-01T07:32:00.000Z")')
    expect(written).toContain('zoned: new Date("2026-01-02T01:04:05.000Z")')

    // Nor does it change once it comes from the cache on disk.
    await rm(join(fixture.dir, '.contentmap/posts'), { recursive: true })
    await createBuilder({ root: fixture.dir }).build()
    expect(await fixture.read('.contentmap/posts/a.js')).toBe(written)
    expect(written).toContain('cached: new Date("2026-01-02T03:04:05.000Z")')
  })

  fixtureTest('reads a data file saved with a byte-order mark', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const data = defineCollection({
  directory: 'content', include: '*.*', schema: z.object({ title: z.string() })
})
const raw = defineCollection({
  directory: 'content', include: '*.toml', parser: 'raw', schema: z.object({ content: z.string() })
})
export default defineConfig({ collections: { data, raw } })`)
    )
    await fixture.write('content/a.toml', '\ufefftitle = "toml"\n')
    await fixture.write('content/b.yaml', '\ufefftitle: yaml\n')
    await fixture.write('content/c.json', '\ufeff{ "title": "json" }')
    await fixture.write('content/d.md', '\ufeff---\ntitle: md\n---\n')
    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).errors).toBe(0)
    expect(builder.documentsOf('data').map(d => d['title'])).toEqual(['toml', 'yaml', 'json', 'md'])
    expect(builder.documentsOf('raw')[0]?.['content']).toBe('title = "toml"\n')
  })

  fixtureTest(
    'matches an extension written without its dot, or in capitals',
    async ({ fixture }) => {
      await fixture.write(
        'contentmap.config.ts',
        config(`
const parser = (name, extension) => ({
  name, extensions: [extension], hasBody: false, parse: ({ content }) => ({ data: { title: content } })
})
const notes = defineCollection({
  directory: 'content', include: '*.*', schema: z.object({ title: z.string() })
})
export default defineConfig({ parsers: [parser('one', 'foo'), parser('two', '.BAR')], collections: { notes } })`)
      )
      await fixture.write('content/a.foo', 'A')
      await fixture.write('content/b.bar', 'B')
      const builder = createBuilder({ root: fixture.dir })
      expect((await builder.build()).diagnostics).toEqual([])
      expect(builder.documentsOf('notes').map(d => d['title'])).toEqual(['A', 'B'])
    }
  )
})

describe('builds that overlap', () => {
  fixtureTest('wait for each other, and each sees the whole project', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const posts = defineCollection({
  directory: 'content', include: '**/*.md', schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => {
    await new Promise(r => setTimeout(r, 5))
    return { title: doc.title, image: await ctx.asset('./logo.svg') }
  }
})
export default defineConfig({ collections: { posts } })`)
    )
    for (let i = 0; i < 40; i++) await fixture.write(`content/${i}.md`, `---\ntitle: P${i}\n---\n`)
    await fixture.write('content/logo.svg', '<svg/>')

    const builder = createBuilder({ root: fixture.dir, concurrency: 4 })
    const events: string[] = []
    builder.on(e => void (e.type.startsWith('build:') && events.push(e.type)))
    const results = await Promise.all([builder.build(), builder.build(), builder.build()])

    // The second reset the first one's state while it ran.
    expect(events).toEqual(Array(3).fill(['build:start', 'build:end']).flat())
    expect(results.map(r => [r.documents, r.errors])).toEqual(Array(3).fill([40, 0]))
    expect(results.map(r => r.cacheHits)).toEqual([0, 40, 40])
    expect(await readdir(join(fixture.dir, 'public/_content'))).toHaveLength(1)
  })

  fixtureTest('one that throws does not stop the next', async ({ fixture }) => {
    const broken = createBuilder({ root: fixture.dir })
    const first = broken.build()
    const second = broken.build().catch((e: Error) => e.name)
    await expect(first).rejects.toThrow(/No contentmap config/)
    expect(await second).toBe('ConfigError')
    await fixture.write('contentmap.config.ts', config(POSTS()))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
    expect((await broken.build()).documents).toBe(1)
  })
})

describe('JSON Schema for editors', () => {
  const schemas = async (fixture: { dir: string }) => {
    const dir = join(fixture.dir, '.contentmap/json-schema')
    const names = await readdir(dir).catch(() => [])
    const read = async (name: string) =>
      [name, JSON.parse(await readFile(join(dir, name), 'utf8'))] as const
    return Object.fromEntries(await Promise.all(names.map(read))) as Record<
      string,
      Record<string, any>
    >
  }
  const CONFIG = (output = '') =>
    config(`
const team = defineCollection({
  directory: 'team', include: '*.{yaml,json}',
  schema: z.object({ name: z.string().describe('Full name'), joined: z.coerce.date(), lead: z.boolean().default(false) })
})
const posts = defineCollection({
  directory: 'content', include: ['**/*.md', '**/*.{md,mdx}'],
  schema: z.object({ title: z.string(), content: z.string() })
})
const news = defineCollection({
  loader: { name: 'none', load: () => ({ records: [], fromCache: false }) }, schema: z.object({ a: z.string() })
})
export default defineConfig({ ${output} collections: { team, posts, news } })`)

  fixtureTest('describes what a file of each collection may hold', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', CONFIG())
    await createBuilder({ root: fixture.dir }).build()
    const found = await schemas(fixture)
    // Not `news`: its records come from a loader, and nobody types them.
    expect(Object.keys(found).sort()).toEqual(['posts.json', 'schema-map.json', 'team.json'])

    // The body is written below the frontmatter, not in it.
    expect(found['posts.json']).toMatchObject({ type: 'object', required: ['title'] })

    // A data file holds one item or a list of them.
    const team = found['team.json']!
    expect(team).toMatchObject({ if: { type: 'array' }, then: { items: team['else'] } })
    expect(team['definitions']['Team']).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Full name' },
        joined: {},
        lead: { type: 'boolean', default: false }
      },
      required: ['name', 'joined']
    })
  })

  fixtureTest('says which files each schema is for', async ({ fixture }) => {
    await fixture.write(
      'apps/web/contentmap.config.ts',
      config(`
const posts = defineCollection({
  directory: '../../content', include: '**/*.md', exclude: ['drafts/**'], typeName: 'Article',
  parser: 'frontmatter-only', schema: z.object({ title: z.string() })
})
const loose = defineCollection({
  directory: '.', include: ['*.md'], schema: z.looseObject({ title: z.string() })
})
export default defineConfig({ onUnknownField: 'fail', collections: { posts, loose } })`)
    )
    await createBuilder({ root: join(fixture.dir, 'apps/web') }).build()
    const map = await fixture.read('apps/web/.contentmap/json-schema/schema-map.json')
    expect(JSON.parse(map)).toEqual({
      $comment: expect.stringContaining('Do not edit'),
      version: 1,
      root: '../..',
      onValidationError: 'fail',
      onUnknownField: 'fail',
      collections: [
        {
          name: 'posts',
          typeName: 'Article',
          schema: 'posts.json',
          directory: '../../content',
          include: ['**/*.md'],
          exclude: ['drafts/**'],
          parser: 'frontmatter-only',
          dropsUnknownFields: true
        },
        {
          name: 'loose',
          typeName: 'Loose',
          schema: 'loose.json',
          directory: '.',
          include: ['*.md'],
          exclude: [],
          dropsUnknownFields: false
        }
      ]
    })
    // Nothing in it that differs from one machine to the next.
    expect(map).not.toContain(fixture.dir)
  })

  fixtureTest('can be turned off, and leaves no stale file', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', CONFIG())
    await createBuilder({ root: fixture.dir, dryRun: true }).build()
    expect(await schemas(fixture)).toEqual({})
    await createBuilder({ root: fixture.dir }).build()

    await fixture.write('contentmap.config.ts', CONFIG().replace('team, posts', 'posts'))
    await createBuilder({ root: fixture.dir }).build()
    const left = await schemas(fixture)
    expect(Object.keys(left).sort()).toEqual(['posts.json', 'schema-map.json'])
    expect(left['schema-map.json']!['collections']).toHaveLength(1)

    await fixture.write('contentmap.config.ts', CONFIG('output: { jsonSchema: false },'))
    await createBuilder({ root: fixture.dir }).build()
    expect(await readdir(join(fixture.dir, '.contentmap'))).not.toContain('json-schema')
  })
})

describe('field suggestions', () => {
  const SCHEMA = `
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), category: z.string().optional() })
})
export default defineConfig({ collections: { posts } })`

  fixtureTest('point an unknown key at an optional field it misspells', async ({ fixture }) => {
    // Suggestions came from the validated output, which holds only the fields
    // the file had. An optional field the file misspelt was absent from it,
    // so `catgeory` got no suggestion at all.
    await fixture.write('contentmap.config.ts', config(SCHEMA))
    await fixture.write('content/a.md', '---\ntitle: A\ncatgeory: x\n---\nbody')

    const result = await createBuilder({ root: fixture.dir }).build()

    const d = result.diagnostics.find(x => x.code === 'CM_UNKNOWN_FIELD')
    expect(d?.field).toBe('catgeory')
    expect(d?.hint).toBe('Did you mean "category"?')
  })

  fixtureTest('survive a date, which JSON Schema cannot describe', async ({ fixture }) => {
    // The validator refused to describe the whole schema over it, so a
    // collection with a `z.coerce.date()` got no suggestion for any field.
    await fixture.write(
      'contentmap.config.ts',
      config(SCHEMA.replace('category:', 'date: z.coerce.date(), category:'))
    )
    await fixture.write('content/a.md', '---\ntitle: A\ndate: 2026-01-01\ncatgeory: x\n---\nbody')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics.find(x => x.code === 'CM_UNKNOWN_FIELD')?.hint).toBe(
      'Did you mean "category"?'
    )
  })

  fixtureTest('name the schema field, not the typo, for a missing one', async ({ fixture }) => {
    // A required `title` missing beside a `tilte` in the file asked "Did you
    // mean "tilte"?", recommending the typo over the field the schema wants.
    await fixture.write('contentmap.config.ts', config(SCHEMA))
    await fixture.write('content/a.md', '---\ntilte: A\n---\nbody')

    const result = await createBuilder({ root: fixture.dir }).build()

    const d = result.diagnostics.find(x => x.code === 'CM_VALIDATION')
    expect(d?.field).toBe('title')
    expect(d?.hint).toBe('The file has "tilte". Did you mean "title"?')
  })
})

describe('diagnostics survive an incremental build', () => {
  fixtureTest('a reused document still reports its warning', async ({ fixture }) => {
    // Reused documents skipped parse and validation, so their diagnostics were
    // simply not produced again: the second build of a dev session reported a
    // clean bill of health for a file that still had the problem.
    await fixture.write('contentmap.config.ts', config(POSTS()))
    await fixture.write('content/a.md', '---\ntitle: A\ncatgeory: x\n---\nbody')
    await fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
    const builder = createBuilder({ root: fixture.dir })

    const first = await builder.build()
    expect(first.diagnostics.map(d => d.code)).toEqual(['CM_UNKNOWN_FIELD'])

    await fixture.write('content/b.md', '---\ntitle: B2\n---\nbody')
    const second = await builder.build()
    expect(second.cacheHits).toBe(1)
    expect(second.diagnostics.map(d => d.code)).toEqual(['CM_UNKNOWN_FIELD'])
  })

  fixtureTest('a failed record in a reused data file still fails', async ({ fixture }) => {
    // The file's other records survived, so it counted as built and was
    // reused: the error vanished and the build passed without the record.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const tags = defineCollection({
  name: 'tags', directory: 'tags', include: '*.yaml', schema: z.object({ name: z.string() })
})
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '*.md', schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { tags, posts } })`)
    )
    await fixture.write('tags/all.yaml', '- name: one\n- name: 2\n- name: three\n')
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
    const builder = createBuilder({ root: fixture.dir })

    const first = await builder.build()
    expect(first.errors).toBe(1)
    expect(first.scanned).toBe(4)

    await fixture.write('content/a.md', '---\ntitle: A2\n---\nbody')
    const second = await builder.build()
    expect(second.errors).toBe(1)
    expect(second.diagnostics[0]?.file).toBe('all.yaml')
    // It was counted by what survived: "1 error in 3 documents".
    expect(second.scanned).toBe(4)
  })
  fixtureTest('a failed record in a data file is tried again', async ({ fixture }) => {
    // Its file counted as built, because the other records were. Adding the
    // tag it asked for changed nothing: the old error was reported until the
    // data file itself was saved.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const tags = defineCollection({
  directory: 'tags', include: '*.yaml', schema: z.object({ label: z.string() })
})
const people = defineCollection({
  directory: 'people', include: '*.yaml', schema: z.object({ name: z.string(), tag: z.string() }),
  transform: async (person, ctx) => {
    if (person.tag === 'maybe' && (await ctx.documents('tags')).length < 2) ctx.skip()
    if (person.tag === 'maybe') return { name: person.name, tag: 'some' }
    return { name: person.name, tag: (await ctx.resolve('tags', person.tag)).label }
  }
})
export default defineConfig({ collections: { tags, people } })`)
    )
    await fixture.write('tags/a.yaml', 'label: A')
    await fixture.write(
      'people/team.yaml',
      '- { name: Ada, tag: a }\n- { name: Bob, tag: b }\n- { name: Cy, tag: maybe }\n'
    )
    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).errors).toBe(1)
    expect(builder.documentsOf('people').map(d => d['name'])).toEqual(['Ada'])

    await fixture.write('tags/b.yaml', 'label: B')
    expect((await builder.build()).errors).toBe(0)
    expect(builder.documentsOf('people').map(d => d['name'])).toEqual(['Ada', 'Bob', 'Cy'])
    // And reused again, now that all of it is built.
    expect((await builder.build()).cacheHits).toBe(3)
  })
  fixtureTest('two files with one id do not mix what they depend on', async ({ fixture }) => {
    // Both were processed under the id they share, so the one that was kept
    // could be recorded with the references of the other. After the duplicate
    // was deleted, an edit to the author it embeds no longer reached the page.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const authors = defineCollection({
  directory: 'authors', include: '*.yaml', schema: z.object({ name: z.string() })
})
const posts = defineCollection({
  directory: 'content', include: '**/*.md', schema: z.object({ by: z.string() }),
  transform: async (post, ctx) => ({ by: (await ctx.resolve('authors', post.by)).name })
})
export default defineConfig({ collections: { authors, posts } })`)
    )
    await fixture.write('authors/ann.yaml', 'name: Ann')
    await fixture.write('authors/bob.yaml', 'name: Bob')
    await fixture.write('content/a.md', '---\nby: ann\n---\n')
    await fixture.write('content/a/index.md', '---\nby: bob\n---\n')
    const builder = createBuilder({ root: fixture.dir })
    const duplicates = async (): Promise<unknown[]> =>
      (await builder.build()).diagnostics.map(d => [d.code, d.file])
    const by = (): unknown[] => builder.documentsOf('posts').map(d => d['by'])
    expect(await duplicates()).toEqual([['CM_DUPLICATE_ID', 'a/index.md']])
    expect(by()).toEqual(['Ann'])

    // An edit to the one that is kept does not make it the duplicate.
    await fixture.write('content/a.md', '---\nby: ann\n---\nedited')
    expect(await duplicates()).toEqual([['CM_DUPLICATE_ID', 'a/index.md']])
    await fixture.write('authors/ann.yaml', 'name: Ann Lee')
    await duplicates()
    expect(by()).toEqual(['Ann Lee'])

    await rm(join(fixture.dir, 'content/a/index.md'))
    expect(await duplicates()).toEqual([])
    await fixture.write('authors/ann.yaml', 'name: Ann Moore')
    await duplicates()
    expect(by()).toEqual(['Ann Moore'])
  })
})

describe('a document named __proto__', () => {
  fixtureTest('is an own key of the module map, not its prototype', async ({ fixture }) => {
    // `{ "__proto__": () => import(...) }` is a prototype setter, quoted or
    // not, so the document vanished from the map and every lookup on it saw
    // a function's properties instead.
    await fixture.write('contentmap.config.ts', config(POSTS()))
    await fixture.write('content/__proto__.md', '---\ntitle: Proto\n---\nbody')
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')

    expect((await createBuilder({ root: fixture.dir }).build()).errors).toBe(0)

    const source = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    const start = source.indexOf('const modules = ') + 'const modules = '.length
    const literal = source.slice(start, source.indexOf('\n}\n', start) + 2)
    const modules = new Function(`return ${literal}`)() as Record<string, unknown>
    expect(Object.getPrototypeOf(modules)).toBe(Object.prototype)
    expect(Object.keys(modules).sort()).toEqual(['__proto__', 'a'])
  })
})

describe('a field named __proto__', () => {
  const PASSTHROUGH = (format: string) => `
const rows = defineCollection({
  name: 'rows', directory: 'data', include: '*.{json,md}', format: '${format}',
  schema: { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } }
})
export default defineConfig({ collections: { rows } })`

  for (const format of ['modules', 'bundle']) {
    fixtureTest(`is emitted as a field, not a prototype (${format})`, async ({ fixture }) => {
      // JSON.parse and YAML both give `__proto__` as an ordinary own key. The
      // index row copied it by assignment, which set the row's prototype, and
      // the build failed with "Class instances cannot be serialized (got
      // Object)". Past that, the serializer wrote `__proto__: {...}`, which
      // in an object literal sets the prototype instead of the field.
      await fixture.write('contentmap.config.ts', config(PASSTHROUGH(format)))
      await fixture.write('data/a.json', '{ "title": "A", "__proto__": { "polluted": true } }')
      await fixture.write('data/b.md', '---\ntitle: B\n__proto__:\n  polluted: true\n---\nbody')

      const result = await createBuilder({ root: fixture.dir }).build()
      expect(result.diagnostics).toEqual([])

      const index = await readFile(join(fixture.dir, '.contentmap/rows/index.js'), 'utf8')
      const start = index.indexOf('const index = ') + 'const index = '.length
      const rows = new Function(
        `return ${index.slice(start, index.indexOf('\n]\n', start) + 2)}`
      )() as Record<string, unknown>[]
      const docs =
        format === 'modules'
          ? await Promise.all(
              ['a', 'b'].map(async id => {
                const path = join(fixture.dir, `.contentmap/rows/${id}.js`)
                const source = await readFile(path, 'utf8')
                return new Function(
                  `return ${source.slice(source.indexOf('export default ') + 15)}`
                )() as Record<string, unknown>
              })
            )
          : rows
      for (const value of [...rows, ...docs]) {
        expect(Object.getPrototypeOf(value)).toBe(Object.prototype)
        expect(Object.hasOwn(value, '__proto__')).toBe(true)
        expect(Object.getOwnPropertyDescriptor(value, '__proto__')?.value).toEqual({
          polluted: true
        })
      }
    })
  }
})

describe('module names cannot collide', () => {
  it('leaves an already-safe id readable', () => {
    // No digest suffix for the common case, or every filename in the output
    // directory becomes unreadable to buy safety almost nobody needs.
    expect(moduleNameFor('hello-world')).toBe('hello-world')
    expect(moduleNameFor('posts.2024')).toBe('posts.2024')
    // Nested documents are universal, so a slash flattens without a suffix.
    // Suffixing them would rename every file in the output directory of every
    // project that has a subdirectory, to guard a case nobody has hit.
    expect(moduleNameFor('a/b')).toBe('a__b')
  })

  it('distinguishes ids that sanitise to the same string', () => {
    // `a b` and `a+b` both became `a__b`, as did every pair of non-latin
    // filenames, since the whole name collapses to `__`. Two documents then
    // raced to write one path and the build died on a rename.
    const pairs = [
      ['a b', 'a+b'],
      ['日本語', '中文'],
      ['hello(world)', 'hello world'],
      ['Привет', 'مرحبا']
    ]
    for (const [x, y] of pairs) {
      expect(moduleNameFor(x), `${x} vs ${y}`).not.toBe(moduleNameFor(y))
    }
  })

  fixtureTest(
    'reports the residual collision rather than racing for the file',
    async ({ fixture }) => {
      // `a/b` flattens to `a__b`, so a file literally named `a__b` beside a
      // directory `a/` still collides. Vanishingly rare, and previously an ENOENT
      // naming a temp file. Now it says what happened.
      await fixture.write(
        'contentmap.config.ts',
        `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md', schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { posts } })
`
      )
      await fixture.write('content/a/b.md', '---\ntitle: Nested\n---\nx')
      await fixture.write('content/a__b.md', '---\ntitle: Flat\n---\nx')

      const result = await createBuilder({ root: fixture.dir }).build()

      expect(result.errors).toBe(1)
      const clash = result.diagnostics.find(d => d.code === 'CM_MODULE_COLLISION')
      expect(clash?.message).toContain('both emit the module')
    }
  )

  fixtureTest('keeps ids that differ only in case apart', async ({ fixture }) => {
    // `About` and `about` emitted About.js and about.js, which are one file on
    // macOS and Windows: the build reported two documents and wrote one, and
    // both index entries loaded whichever was written last.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, defineLoader } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const pages = defineCollection({
  loader: defineLoader({ name: 'cms', load: () => ({ fromCache: false, records: [
    { id: 'About', data: { title: 'capital' }, digest: '1' },
    { id: 'about', data: { title: 'lower' }, digest: '2' }
  ] }) }),
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { pages } })
`
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)

    const dir = join(fixture.dir, '.contentmap/pages')
    const modules = (await readdir(dir)).filter(f => f !== 'index.js')
    expect(new Set(modules.map(f => f.toLowerCase())).size).toBe(2)
    const titles = await Promise.all(modules.map(f => readFile(join(dir, f), 'utf8')))
    expect(titles.join('\n')).toContain('"capital"')
    expect(titles.join('\n')).toContain('"lower"')
  })

  fixtureTest('survive a rename that changes only the case', async ({ fixture }) => {
    // On macOS and Windows both names are one file. The new module and the new
    // copy of the image were written over the old ones, which were then
    // removed as leftovers, and the build reported success.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ logo: z.string() }),
  transform: async (doc, ctx) => ({ logo: await ctx.asset(doc.logo) })
})
export default defineConfig({ collections: { posts } })`)
    )
    await fixture.write('content/Logo.png', 'an image')
    await fixture.write('content/about.md', '---\nlogo: ./Logo.png\n---\n')
    const live = createBuilder({ root: fixture.dir })
    await live.build()

    await rename(join(fixture.dir, 'content/Logo.png'), join(fixture.dir, 'content/logo.png'))
    await rename(join(fixture.dir, 'content/about.md'), join(fixture.dir, 'content/About.md'))
    await fixture.write('content/About.md', '---\nlogo: ./logo.png\n---\n')
    await live.build()

    // The names as listed, not as opened: a deploy from here to Linux needs them.
    const listed = async (dir: string) => (await readdir(join(fixture.dir, dir))).sort()
    expect(await listed('.contentmap/posts')).toEqual(['About.js', 'index.js'])
    expect(await listed('public/_content')).toEqual([expect.stringMatching(/^logo-\w{8}\.png$/)])

    await rename(join(fixture.dir, 'content/About.md'), join(fixture.dir, 'content/about.md'))
    await live.build()
    expect(await listed('.contentmap/posts')).toEqual(['about.js', 'index.js'])
  })

  fixtureTest('a document whose id is "index" keeps its own module', async ({ fixture }) => {
    // Both it and the collection's index were written to index.js.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, defineLoader } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const schema = z.object({ title: z.string() })
const pages = defineCollection({ directory: 'content', include: '**/*.md', schema })
const cms = defineCollection({
  schema,
  loader: defineLoader({
    name: 'cms',
    load: () => ({
      fromCache: false,
      records: ['index', 'Index'].map(id => ({ id, data: { title: id }, digest: id }))
    })
  })
})
export default defineConfig({ collections: { pages, cms } })
`
    )
    await fixture.write('content/index/index.md', '---\ntitle: Home\n---\n')
    await fixture.write('content/about.md', '---\ntitle: About\n---\n')
    expect((await createBuilder({ root: fixture.dir }).build()).errors).toBe(0)

    const { pages, cms } = await importGenerated(fixture)
    expect(pages.ids()).toEqual(['about', 'index'])
    expect((await pages.load('index')).title).toBe('Home')
    expect((await cms.load('index')).title).toBe('index')
    expect((await cms.load('Index')).title).toBe('Index')
  })

  it('stays under the length a filesystem allows', () => {
    const deep = (page: string) =>
      [
        ...Array.from({ length: 6 }, (_, i) => `a-descriptively-named-section-of-the-docs-${i}`),
        page
      ].join('/')
    const name = moduleNameFor(deep('one'))
    expect(name.length).toBeLessThan(220)
    expect(name).not.toBe(moduleNameFor(deep('two')))
    // Names that already fitted keep the file they have.
    expect(moduleNameFor('guides/getting-started')).toBe('guides__getting-started')
  })

  it('is stable for the same id', () => {
    // The filename is referenced from the index, so it has to be a pure
    // function of the id and not of anything about this build.
    expect(moduleNameFor('日本語')).toBe(moduleNameFor('日本語'))
  })

  it('never starts with a digit', () => {
    expect(moduleNameFor('2024-review')).toMatch(/^[_A-Za-z]/)
    expect(moduleNameFor('2024 review')).toMatch(/^[_A-Za-z]/)
  })
})

describe('collections named like something in the generated module', () => {
  fixtureTest('export under their own name, and load', async ({ fixture }) => {
    // `const index` and `const modules` were each declared twice: the build
    // passed, and the application failed to parse the module.
    const names = ['index', 'modules', 'Date', 'queries']
    await fixture.write(
      'contentmap.config.ts',
      config(`
const entry = () => defineCollection({
  directory: 'content', include: '**/*.md', schema: z.object({ title: z.string(), on: z.coerce.date() })
})
export default defineConfig({ collections: { ${names.map(n => `${n}: entry()`).join(', ')} } })`)
    )
    await fixture.write('content/a.md', '---\ntitle: A\non: 2026-01-02\n---\nx')
    expect((await createBuilder({ root: fixture.dir }).build()).errors).toBe(0)

    const generated = await importGenerated(fixture)
    for (const name of names) {
      expect(generated[name].all()[0].on, name).toEqual(new Date('2026-01-02'))
      expect((await generated[name].load('a')).title, name).toBe('A')
    }

    // The collection `queries` declares the type `Query`, so the import of
    // that name has to make way.
    const dts = await readFile(join(fixture.dir, '.contentmap/index.d.ts'), 'utf8')
    expect(dts).toContain("import type { InferDoc, InferIndex, Query as Query_ } from 'contentmap'")
    expect(dts).toContain('export type Query = InferDoc<typeof __config, "queries">')
    expect(dts).toContain('export declare const queries: Query_<Query, keyof QueryIndex>')
  })
})

describe('documents whose filenames differ only in punctuation', () => {
  fixtureTest('all reach the output', async ({ fixture }) => {
    // A space and a plus are ordinary filenames. Both used to produce the same
    // module path, and the build failed on an ENOENT naming a temp file.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md', schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { posts } })
`
    )
    await fixture.write('content/a b.md', '---\ntitle: Space\n---\nx')
    await fixture.write('content/a+b.md', '---\ntitle: Plus\n---\nx')
    await fixture.write('content/日本語.md', '---\ntitle: Japanese\n---\nx')
    await fixture.write('content/中文.md', '---\ntitle: Chinese\n---\nx')

    const result = await createBuilder({ root: fixture.dir }).build()

    expect(result.errors).toBe(0)
    expect(result.documents).toBe(4)
    const modules = (await readdir(join(fixture.dir, '.contentmap/posts'))).filter(
      f => f !== 'index.js'
    )
    expect(new Set(modules).size, `distinct modules: ${modules}`).toBe(4)
  })
})
