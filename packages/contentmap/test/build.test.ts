import { describe, expect, it } from 'vitest'
import { chmod, readFile, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBuilder } from '../src/builder.ts'
import { ConfigError } from '../src/config/resolve.ts'
import { fixtureTest } from './helpers.ts'

// Temp fixtures live outside the workspace, so `contentmap` is not resolvable
// from them. Import our source by absolute URL instead.
const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href
const ZOD = 'zod'

const config = (body: string): string =>
  `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}\n` +
  `import { z } from ${JSON.stringify(ZOD)}\n\n${body}\n`

const POSTS = `
const posts = defineCollection({
  name: 'posts',
  directory: 'content',
  include: '**/*.md',
  schema: z.object({ title: z.string().max(20), date: z.coerce.date(), content: z.string() })
})
export default defineConfig({ collections: { posts } })
`

describe('build pipeline', () => {
  fixtureTest('builds documents and emits per-document modules', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\ndate: 2026-01-01\n---\nBody A')
    await fixture.write('content/sub/b.md', '---\ntitle: B\ndate: 2026-01-02\n---\nBody B')

    const result = await createBuilder({ root: fixture.dir }).build()

    expect(result.errors).toBe(0)
    expect(result.documents).toBe(2)
    await expect(stat(join(fixture.dir, '.contentmap/posts/a.js'))).resolves.toBeTruthy()
    await expect(stat(join(fixture.dir, '.contentmap/posts/sub__b.js'))).resolves.toBeTruthy()

    const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(index).toContain("from 'contentmap/runtime'")
    // Bodies are heavy: they belong in the document module, never the index.
    expect(index).not.toContain('Body A')
  })

  fixtureTest('marks the generated directory as ESM', async ({ fixture }) => {
    // Every generated module is ESM. Without this, Node parses one as
    // CommonJS, fails, reparses it and warns — which anything importing the
    // output from a project that is not itself `"type": "module"` sees on
    // every build. A migrated blog's feed script printed it twice.
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\ndate: 2026-01-01\n---\nBody A')

    await createBuilder({ root: fixture.dir }).build()

    const manifest = await readFile(join(fixture.dir, '.contentmap/package.json'), 'utf8')
    expect(JSON.parse(manifest)).toEqual({ type: 'module' })
  })

  fixtureTest('gives a transform the absolute path of its own file', async ({ fixture }) => {
    // `meta.filePath` is relative to the collection's directory, so a
    // transform wanting to stat its own source had to rebuild the path from
    // the configured directory and assume the process was running in the
    // project root. Migrating svgl, whose transform reads file timestamps,
    // that assumption was the whole difficulty.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { readFileSync } from 'node:fs'
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content/deep', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: (doc, ctx) => ({
    title: doc.title,
    // Read back through the path the context handed over: if it is wrong,
    // or relative to the wrong place, this throws.
    echoed: readFileSync(ctx.sourcePath, 'utf8').includes('body-marker') ? 'read-it' : 'wrong-file'
  })
})
export default defineConfig({ collections: { posts } })
`
    )
    await fixture.write('content/deep/a.md', '---\ntitle: A\n---\nbody-marker')

    await createBuilder({ root: fixture.dir }).build()

    const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(doc).toContain('read-it')
  })

  fixtureTest('leaves sourcePath undefined for a document with no file', async ({ fixture }) => {
    // A loader's records were handed the identifier the loader invented, which
    // is not something `stat` can open. Nothing is the honest answer.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, defineLoader } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const probe = defineCollection({
  name: 'probe',
  loader: defineLoader({
    name: 'probe',
    load: () => ({ records: [{ id: 'x', data: { title: 'X' }, digest: 'd' }], fromCache: false })
  }),
  schema: z.object({ title: z.string() }),
  transform: (doc, ctx) => ({ title: doc.title, had: String(ctx.sourcePath) })
})
export default defineConfig({ collections: { probe } })
`
    )

    await createBuilder({ root: fixture.dir }).build()

    const doc = await readFile(join(fixture.dir, '.contentmap/probe/x.js'), 'utf8')
    expect(doc).toContain('"undefined"')
  })

  fixtureTest('emits documents in a stable order', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    for (const n of ['c', 'a', 'b']) {
      await fixture.write(`content/${n}.md`, `---\ntitle: ${n}\ndate: 2026-01-01\n---\nx`)
    }
    const dts = await createBuilder({ root: fixture.dir }).build()
    expect(dts.errors).toBe(0)
    const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(index.indexOf('"a"')).toBeLessThan(index.indexOf('"b"'))
    expect(index.indexOf('"b"')).toBeLessThan(index.indexOf('"c"'))
  })

  fixtureTest('yields N documents from a root-level array', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const tags = defineCollection({
  name: 'tags', directory: 'content', include: '*.yaml',
  schema: z.object({ name: z.string() })
})
export default defineConfig({ collections: { tags } })`)
    )
    await fixture.write('content/tags.yaml', '- name: alpha\n- name: beta\n- name: gamma')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    expect(result.documents).toBe(3)
  })

  fixtureTest('dispatches parsers per file, not per collection', async ({ fixture }) => {
    // content-collections fixes one parser per collection, so this exact case
    // feeds the JSON through gray-matter and fails validation.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const mixed = defineCollection({
  name: 'mixed', directory: 'content', include: ['**/*.md', '**/*.json'],
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { mixed } })`)
    )
    await fixture.write('content/a.md', '---\ntitle: From markdown\n---\nbody')
    await fixture.write('content/b.json', '{ "title": "From json" }')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    expect(result.documents).toBe(2)
  })

  fixtureTest('skips writes when bytes are unchanged', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\ndate: 2026-01-01\n---\nBody')
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const target = join(fixture.dir, '.contentmap/posts/a.js')
    const before = (await stat(target)).mtimeMs
    await new Promise(r => setTimeout(r, 20))
    await createBuilder({ root: fixture.dir }).build()
    // An identical rewrite would bump mtime and fire a spurious HMR update.
    expect((await stat(target)).mtimeMs).toBe(before)
  })
})

describe('correctness guarantees', () => {
  fixtureTest('fails the build on a validation error by default', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write(
      'content/bad.md',
      '---\ntitle: This title is far too long to pass\ndate: 2026-01-01\n---\nx'
    )
    const result = await createBuilder({ root: fixture.dir }).build()

    // velite emits the violating record and exits 0; the generated .d.ts then
    // asserts a type the data does not satisfy.
    expect(result.errors).toBeGreaterThan(0)
    expect(result.documents).toBe(0)
    const d = result.diagnostics.find(x => x.code === 'CM_VALIDATION')
    expect(d?.field).toBe('title')
    expect(d?.file).toBe('bad.md')
    expect(d?.severity).toBe('error')
  })

  fixtureTest('keeps the document when validation is downgraded to warn', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write(
      'content/bad.md',
      '---\ntitle: This title is far too long to pass\ndate: 2026-01-01\n---\nx'
    )
    const result = await createBuilder({
      root: fixture.dir,
      onValidationError: 'warn'
    }).build()
    expect(result.errors).toBe(0)
    expect(result.warnings).toBeGreaterThan(0)
    expect(result.documents).toBe(1)
  })

  // chmod(0o000) does not make a file unreadable on Windows — it maps to the
  // read-only attribute, which still permits reads — so the read this asserts
  // on simply succeeds there. The guarantee still holds on Windows; only this
  // way of provoking it does not exist.
  fixtureTest.skipIf(process.platform === 'win32')(
    'reports read failures rather than silently dropping them',
    async ({ fixture }) => {
      await fixture.write('contentmap.config.ts', config(POSTS))
      await fixture.write('content/ok.md', '---\ntitle: OK\ndate: 2026-01-01\n---\nx')
      // An unreadable file matches the glob but fails to read — the same shape as
      // the fd-exhaustion case that cost content-collections 92% of a corpus.
      const locked = await fixture.write('content/locked.md', '---\ntitle: L\n---\nx')
      await chmod(locked, 0o000)

      const result = await createBuilder({ root: fixture.dir }).build()
      expect(result.errors).toBeGreaterThan(0)
      expect(result.diagnostics.some(d => d.code === 'CM_READ')).toBe(true)
    }
  )

  // mtime is pinned to a whole number of milliseconds on BOTH sides. Reading it
  // back as a Date and restoring that truncates sub-millisecond precision, so
  // the "restored" mtime silently differs from the recorded one and the file
  // gets re-read for the wrong reason — which is how the first draft of these
  // tests passed without exercising anything.
  const PINNED = new Date(1_767_225_600_000)

  fixtureTest('sees a rewrite that lands in the same millisecond', async ({ fixture }) => {
    // mtime has millisecond resolution and two saves inside one millisecond are
    // ordinary while editing. Without a watcher to appeal to there is nothing
    // else to consult, so mtime alone would call this unchanged and emit stale
    // output — the silent-wrong-answer failure this project exists to avoid.
    // Size comes free from the same stat and catches it.
    await fixture.write('contentmap.config.ts', config(POSTS))
    const doc = await fixture.write('content/a.md', '---\ntitle: Before\ndate: 2026-01-01\n---\nx')
    await utimes(doc, PINNED, PINNED)

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()

    await writeFile(doc, '---\ntitle: After the edit\ndate: 2026-01-01\n---\nx')
    await utimes(doc, PINNED, PINNED)
    expect((await stat(doc)).mtimeMs).toBe(PINNED.getTime())

    await builder.build()

    const emitted = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(emitted).toContain('After the edit')
  })

  fixtureTest('cannot see a same-millisecond rewrite of identical length', async ({ fixture }) => {
    // The honest limit of a stat-only prefilter: identical mtime AND identical
    // byte count is indistinguishable from no edit without reading the file,
    // which is the cost the prefilter exists to avoid. Asserted so the boundary
    // is a stated property rather than a surprise — a watcher closes it, since
    // a file it names is read regardless of what its mtime claims.
    await fixture.write('contentmap.config.ts', config(POSTS))
    const doc = await fixture.write('content/a.md', '---\ntitle: Aaa\ndate: 2026-01-01\n---\nx')
    await utimes(doc, PINNED, PINNED)

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()

    await writeFile(doc, '---\ntitle: Bbb\ndate: 2026-01-01\n---\nx')
    await utimes(doc, PINNED, PINNED)

    await builder.build()

    const emitted = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
    expect(emitted).toContain('Aaa')
  })

  fixtureTest('replays events to a late subscriber', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\ndate: 2026-01-01\n---\nx')

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()

    // Subscribing AFTER the build still yields every event. This is the hole
    // that let content-collections emit 2,758 read errors into the void.
    const seen: string[] = []
    builder.on(e => seen.push(e.type))
    expect(seen).toContain('build:start')
    expect(seen).toContain('build:end')
  })

  fixtureTest('replays the latest build, not every build since start', async ({ fixture }) => {
    // Every event of every build was kept for replay, each `build:end`
    // holding a whole BuildResult: a long watch session only ever grew, and
    // a late subscriber was handed every build it missed.
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\ndate: 2026-01-01\n---\nx')

    const builder = createBuilder({ root: fixture.dir })
    for (let i = 0; i < 5; i++) await builder.build()

    const seen: string[] = []
    builder.on(e => seen.push(e.type))
    expect(seen.filter(t => t === 'build:start')).toHaveLength(1)
    expect(seen.filter(t => t === 'build:end')).toHaveLength(1)
  })

  fixtureTest('offers a did-you-mean for a misspelled field', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), category: z.string(), content: z.string() })
})
export default defineConfig({ collections: { posts } })`)
    )
    await fixture.write('content/a.md', '---\ntitle: A\ncatgeory: news\n---\nx')
    const result = await createBuilder({ root: fixture.dir }).build()
    const d = result.diagnostics.find(x => x.field === 'category')
    expect(d?.hint).toMatch(/catgeory/)
  })
})

describe('config validation', () => {
  fixtureTest('rejects colliding generated type names', async ({ fixture }) => {
    // content-collections emits `import allPosts` twice here — a SyntaxError,
    // while reporting a successful build.
    await fixture.write(
      'contentmap.config.ts',
      config(`
const post = defineCollection({ name: 'post', directory: 'content', include: '*.md', schema: z.object({ title: z.string() }) })
const posts = defineCollection({ name: 'posts', directory: 'content', include: '*.md', schema: z.object({ title: z.string() }) })
export default defineConfig({ collections: { post, posts } })`)
    )
    await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(/type name "Post"/)
  })

  fixtureTest('rejects a non-identifier collection name', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const a = defineCollection({ name: 'my-posts', directory: 'content', include: '*.md', schema: z.object({ t: z.string() }) })
export default defineConfig({ collections: { a } })`)
    )
    await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(
      /valid JavaScript identifier/
    )
  })

  fixtureTest('rejects a schema that is not a Standard Schema', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`
const a = defineCollection({ name: 'a', directory: 'content', include: '*.md', schema: { title: 'string' } })
export default defineConfig({ collections: { a } })`)
    )
    await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(/Standard Schema/)
  })

  fixtureTest('rejects a concurrency that is not a number', async ({ fixture }) => {
    // Number(process.env.UNSET) is NaN. It built 0 documents and exited 0
    // for `concurrency`, and crashed inside the reader for `readConcurrency`.
    for (const key of ['concurrency', 'readConcurrency']) {
      await fixture.write(
        'contentmap.config.ts',
        config(`
const posts = defineCollection({ name: 'posts', directory: 'content', include: '*.md', schema: z.object({ title: z.string() }) })
export default defineConfig({ collections: { posts }, ${key}: Number(undefined) })`)
      )
      await fixture.write('content/a.md', '---\ntitle: A\n---\n')
      const error = await createBuilder({ root: fixture.dir })
        .build()
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ConfigError)
      expect((error as Error).message).toContain(`\`${key}\``)
    }
  })

  fixtureTest('refuses an output directory that holds the project', async ({ fixture }) => {
    // `clean` removes the output directory. Pointed at the content, or at the
    // project root, it deleted the very files the build reads.
    for (const dir of ['content', '.', 'content/..']) {
      await fixture.write(
        'contentmap.config.ts',
        config(`
const posts = defineCollection({ name: 'posts', directory: 'content/posts', include: '*.md', schema: z.object({ title: z.string() }) })
export default defineConfig({ collections: { posts }, output: { dir: ${JSON.stringify(dir)}, clean: true } })`)
      )
      await fixture.write('content/posts/a.md', '---\ntitle: A\n---\n')
      await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(
        /output\.dir .* contains/
      )
      await expect(stat(join(fixture.dir, 'content/posts/a.md'))).resolves.toBeTruthy()
      await expect(stat(join(fixture.dir, 'contentmap.config.ts'))).resolves.toBeTruthy()
    }
  })

  fixtureTest('refuses the content under another spelling', async ({ fixture }) => {
    // Compared as written, `Content` was not `content`, but on macOS and
    // Windows it is the same directory, as a symlink is its target: the build
    // wrote its output into the content and `--clean` deleted the posts.
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\n')
    const spellings: string[] = []
    if (process.platform !== 'win32') {
      await symlink(join(fixture.dir, 'content'), join(fixture.dir, 'linked'), 'dir')
      spellings.push('linked', 'linked/posts')
    }
    const caseInsensitive = await stat(join(fixture.dir, 'CONTENT')).then(
      () => true,
      () => false
    )
    if (caseInsensitive) spellings.push('Content', 'CONTENT/posts')
    expect(spellings.length).toBeGreaterThan(0)
    for (const dir of spellings) {
      await fixture.write(
        'contentmap.config.ts',
        config(`
const posts = defineCollection({ name: 'posts', directory: 'content/posts', include: '*.md', schema: z.object({ title: z.string() }) })
export default defineConfig({ collections: { posts }, output: { dir: ${JSON.stringify(dir)}, clean: true } })`)
      )
      // On Windows the paths already compare case-insensitively as written,
      // so the error may not need the on-disk spelling to say it.
      await expect(createBuilder({ root: fixture.dir }).build(), dir).rejects.toThrow(
        /output\.dir .* contains the directory of collection "posts"/
      )
      await expect(stat(join(fixture.dir, 'content/posts/a.md'))).resolves.toBeTruthy()
    }
  })

  fixtureTest('does not walk up to a parent directory config', async ({ fixture }) => {
    // velite recurses three levels up and can silently adopt a monorepo
    // parent's config.
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('nested/app/.keep', '')
    await expect(createBuilder({ root: join(fixture.dir, 'nested/app') }).build()).rejects.toThrow(
      ConfigError
    )
  })
})
