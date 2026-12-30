import { access, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect } from 'vitest'
import { createBuilder } from '../src/builder.ts'
import { run } from '../src/cli/run.ts'
import type { AnyDocument } from '../src/types.ts'
import { fixtureTest, type Fixture } from './helpers.ts'

const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

const HEAD = `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
`

/** One `posts` collection; `options` follows its schema, `config` follows `collections`. */
const CONFIG = (options = 'draft: doc => doc.draft', config = ''): string => `${HEAD}
const posts = defineCollection({
  directory: 'content', include: '**/*.{md,yaml}',
  schema: z.object({ title: z.string(), draft: z.boolean().optional() }),
  ${options}
})
export default defineConfig({ collections: { posts }, ${config} })
`

const post = (title: string, extra = ''): string => `---\ntitle: ${title}\n${extra}---\nbody`

async function seed(fixture: Fixture, config = CONFIG()): Promise<void> {
  await fixture.write('contentmap.config.ts', config)
  await fixture.write('content/live.md', post('Live'))
  await fixture.write('content/wip.md', post('Wip', 'draft: true\n'))
}

const ids = (documents: readonly AnyDocument[]): string[] => documents.map(d => d._meta.id)

async function build(fixture: Fixture, options: { drafts?: boolean } = {}) {
  const builder = createBuilder({ root: fixture.dir, ...options })
  const result = await builder.build()
  return { builder, result, ids: ids(builder.documentsOf('posts')) }
}

/** Every file under a directory, joined, so a leak anywhere shows. */
async function everything(dir: string): Promise<string> {
  const files = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])
  const texts = await Promise.all(
    files
      .filter(f => f.isFile())
      .map(async f => `${f.name}\n${await readFile(join(f.parentPath, f.name), 'utf8')}`)
  )
  return texts.join('\n')
}

describe('a build', () => {
  fixtureTest('leaves drafts out unless told to include them', async ({ fixture }) => {
    await seed(fixture)
    const out = await build(fixture)
    expect(out.ids).toEqual(['live'])
    expect(out.result).toMatchObject({
      errors: 0,
      documents: 1,
      drafts: { found: 1, included: false }
    })

    const preview = await build(fixture, { drafts: true })
    expect(preview.ids).toEqual(['live', 'wip'])
    expect(preview.result).toMatchObject({
      documents: 2,
      drafts: { found: 1, included: true }
    })
  })

  fixtureTest('a deleted draft is not offered for publishing', async ({ fixture }) => {
    // The drafts that had gone were forgotten after the documents ran, so the
    // page that still names one was told to publish a file that is not there.
    await seed(
      fixture,
      CONFIG(`draft: doc => doc.draft,
  transform: async (doc, ctx) => ({ ...doc, next: await ctx.reference('posts', 'wip') })`)
    )
    const builder = createBuilder({ root: fixture.dir })
    const hints = async () => (await builder.build()).diagnostics.map(d => d.hint)
    expect(await hints()).toEqual([expect.stringContaining('"wip" is a draft')])
    await rm(join(fixture.dir, 'content/wip.md'))
    expect(await hints()).toEqual(['1 document(s) in that collection.'])
  })

  fixtureTest('a build beside a dev session does not take its drafts away', async ({ fixture }) => {
    // Both write one output directory. The session trusted that its index was
    // the one it had written, so after a `contentmap build` the draft was
    // missing until something changed the index.
    const output = async (): Promise<string[]> =>
      await Promise.all(['index', 'live'].map(name => fixture.read(`.contentmap/posts/${name}.js`)))
    await seed(
      fixture,
      CONFIG(`draft: doc => doc.draft,
  transform: async (doc, ctx) => ({ ...doc, others: (await ctx.siblings()).length })`)
    )
    const dev = createBuilder({ root: fixture.dir, drafts: true })
    await dev.build()
    const [index, live] = await output()

    await build(fixture)
    const [builtIndex, builtLive] = await output()
    expect(builtIndex).not.toBe(index)
    expect(builtLive).not.toBe(live)
    await dev.build()
    expect(await output()).toEqual([index, live])

    // Left alone, it is not written again: a new mtime is a reload in Vite.
    const { mtimeMs } = await stat(join(fixture.dir, '.contentmap/posts/index.js'))
    await dev.build()
    expect((await stat(join(fixture.dir, '.contentmap/posts/index.js'))).mtimeMs).toBe(mtimeMs)
  })

  fixtureTest('removes what an earlier build with drafts wrote', async ({ fixture }) => {
    // `contentmap dev` all day, then `contentmap build` in the same folder:
    // the one that ships must not carry the draft, its module or its image.
    await seed(
      fixture,
      CONFIG(`draft: doc => doc.draft,
  transform: async (doc, ctx) => doc.draft ? { ...doc, cover: await ctx.asset('./wip.png') } : doc`)
    )
    await fixture.write('content/wip.md', post('Unreleased', 'draft: true\n'))
    await fixture.writeBytes('content/wip.png', new Uint8Array([1, 2, 3]))

    await build(fixture, { drafts: true })
    const generated = join(fixture.dir, '.contentmap/posts')
    expect(await everything(generated)).toContain('Unreleased')
    expect(await everything(join(fixture.dir, 'public'))).toContain('wip')

    await build(fixture)
    expect(await everything(generated)).not.toContain('Unreleased')
    expect(await everything(join(fixture.dir, 'public'))).not.toContain('wip')
  })

  fixtureTest('never transforms a draft it leaves out', async ({ fixture }) => {
    await seed(
      fixture,
      CONFIG(`draft: doc => doc.draft,
  transform: doc => { if (doc.draft) throw new Error('ran on a draft'); return doc }`)
    )
    expect((await build(fixture)).result.errors).toBe(0)
    expect((await build(fixture, { drafts: true })).result.errors).toBe(1)
  })

  fixtureTest('hides them from siblings(), documents() and afterBuild', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `${HEAD}
const schema = z.object({ title: z.string(), draft: z.boolean().optional() })
const posts = defineCollection({
  directory: 'content', include: '*.md', schema, draft: doc => doc.draft,
  transform: async (doc, ctx) => ({ ...doc, beside: (await ctx.siblings()).map(d => d.title) })
})
const pages = defineCollection({
  directory: 'pages', include: '*.md', schema,
  transform: async (doc, ctx) => ({ ...doc, all: (await ctx.documents(posts)).map(d => d.title) })
})
export default defineConfig({
  collections: { posts, pages },
  afterBuild: ctx => ctx.writeFile('titles.json', JSON.stringify(ctx.documents(posts).map(d => d.title)))
})
`
    )
    await fixture.write('content/live.md', post('Live'))
    await fixture.write('content/other.md', post('Other'))
    await fixture.write('content/wip.md', post('Wip', 'draft: true\n'))
    await fixture.write('pages/home.md', post('Home'))

    const { builder, result } = await build(fixture)
    expect(result.errors).toBe(0)
    expect(builder.documentsOf('posts').map(d => d['beside'])).toEqual([['Other'], ['Live']])
    expect(builder.documentsOf('pages')[0]?.['all']).toEqual(['Live', 'Other'])
    expect(await fixture.read('titles.json')).toBe('["Live","Other"]')
  })

  fixtureTest('is not failed by a draft that is still half written', async ({ fixture }) => {
    await seed(fixture)
    await fixture.write('content/wip.md', '---\ndraft: true\ntags: [x]\n---\nno title yet')
    const out = await build(fixture)
    expect(out.result.diagnostics).toEqual([])
    expect(out.result.drafts.found).toBe(1)

    // Included, it is a document like any other, and says what is missing.
    const preview = await build(fixture, { drafts: true })
    expect(preview.result.diagnostics.map(d => d.code)).toEqual(['CM_VALIDATION'])
  })

  fixtureTest('still fails on an invalid document that is not a draft', async ({ fixture }) => {
    await seed(fixture)
    // The string "true" is not a draft: the schema wanted a boolean, and
    // guessing would hide a post its author thinks is published.
    await fixture.write('content/typo.md', post('Typo', 'draft: "true"\n'))
    const { result } = await build(fixture)
    expect(result.diagnostics.map(d => [d.code, d.file])).toEqual([['CM_VALIDATION', 'typo.md']])
    expect(result.drafts.found).toBe(1)
  })
})

describe('the draft option', () => {
  fixtureTest('can decide by folder or file name', async ({ fixture }) => {
    await seed(fixture, CONFIG("draft: doc => doc._meta.id.startsWith('drafts/')"))
    await fixture.write('content/drafts/idea.md', post('Idea'))
    expect((await build(fixture)).ids).toEqual(['live', 'wip'])
  })

  fixtureTest('is not given the build-internal digest', async ({ fixture }) => {
    await seed(fixture, CONFIG("draft: doc => 'digest' in doc._meta"))
    expect((await build(fixture)).result.drafts.found).toBe(0)
  })

  for (const [name, option, message] of [
    ['throws', "draft: () => { throw new Error('no such field') }", /no such field/],
    ['is async', 'draft: async doc => doc.draft', /must return true or false, got a promise/],
    ['returns a string', "draft: () => 'yes'", /must return true or false, got string/]
  ] as const) {
    fixtureTest(`fails the build, naming the file, when it ${name}`, async ({ fixture }) => {
      await seed(fixture, CONFIG(option))
      for (const drafts of [false, true]) {
        const { result, ids } = await build(fixture, { drafts })
        expect(ids).toEqual([])
        expect(result.diagnostics.map(d => [d.code, d.severity, d.file])).toEqual([
          ['CM_DRAFT', 'error', 'live.md'],
          ['CM_DRAFT', 'error', 'wip.md']
        ])
        expect(result.diagnostics[0]?.message).toMatch(message)
      }
    })
  }

  fixtureTest('must be a function', async ({ fixture }) => {
    await seed(fixture, CONFIG('draft: true'))
    await expect(build(fixture)).rejects.toMatchObject({
      name: 'ConfigError',
      message: expect.stringContaining('`draft` that is not a function')
    })
  })

  fixtureTest('refuses a `drafts` that is not a boolean', async ({ fixture }) => {
    // `drafts: process.env.PREVIEW` is the string "false", which is truthy.
    await seed(fixture)
    await expect(build(fixture, { drafts: 'false' as never })).rejects.toMatchObject({
      name: 'ConfigError',
      message: expect.stringContaining('`drafts` must be true or false, got "false"')
    })
  })
})

describe('a reference to a draft', () => {
  const RELATED = (target: string): string => `${HEAD}
const authors = defineCollection({
  directory: 'authors', include: '*.md', draft: doc => doc.draft,
  schema: z.object({ title: z.string(), draft: z.boolean().optional() })
})
const posts = defineCollection({
  directory: 'content', include: '*.md', draft: doc => doc.draft,
  schema: z.object({ title: z.string(), draft: z.boolean().optional() }),
  transform: async (doc, ctx) => { await ctx.${target}; return doc }
})
export default defineConfig({ collections: { authors, posts } })
`
  for (const [kind, target, named] of [
    ['another collection', "reference(authors, 'ada')", '"ada" is a draft'],
    ['its own collection', "reference('posts', 'wip')", '"wip" is a draft'],
    ['a list', "resolveMany(authors, ['ada', 'bob', 'cy'])", '"ada", "bob" are drafts']
  ] as const) {
    fixtureTest(`into ${kind} says it is a draft`, async ({ fixture }) => {
      await fixture.write('contentmap.config.ts', RELATED(target))
      await fixture.write('content/live.md', post('Live'))
      await fixture.write('content/wip.md', post('Wip', 'draft: true\n'))
      await fixture.write('authors/ada.md', post('Ada', 'draft: true\n'))
      await fixture.write('authors/bob.md', post('Bob', 'draft: true\n'))
      await fixture.write('authors/cy.md', post('Cy'))

      const { result } = await build(fixture)
      expect(result.diagnostics).toHaveLength(1)
      expect(result.diagnostics[0]).toMatchObject({ code: 'CM_TRANSFORM', file: 'live.md' })
      expect(result.diagnostics[0]?.hint).toContain(named)
      expect(result.diagnostics[0]?.hint).toContain('--drafts')
      expect((await build(fixture, { drafts: true })).result.errors).toBe(0)
    })
  }
})

describe('rebuilding', () => {
  fixtureTest('keeps counting a draft that shares a file', async ({ fixture }) => {
    // The file is reused, not read again, because its other record was kept.
    await fixture.write('contentmap.config.ts', CONFIG())
    await fixture.write('content/all.yaml', '- title: One\n- title: Two\n  draft: true\n')
    const builder = createBuilder({ root: fixture.dir })
    for (const _ of [1, 2]) {
      const result = await builder.build()
      expect(result.drafts).toEqual({ found: 1, included: false })
      expect(ids(builder.documentsOf('posts'))).toEqual(['all[0]'])
    }
  })

  for (const drafts of [false, true]) {
    fixtureTest(
      `follows a post in and out of draft, drafts ${drafts ? 'included' : 'left out'}`,
      async ({ fixture }) => {
        await seed(fixture)
        const builder = createBuilder({ root: fixture.dir, drafts })
        const state = async () => {
          const result = await builder.build()
          return [ids(builder.documentsOf('posts')).join(' '), result.drafts.found]
        }
        const withDraft = drafts ? 'live wip' : 'live'
        expect(await state()).toEqual([withDraft, 1])
        await fixture.write('content/wip.md', post('Wip, published'))
        expect(await state()).toEqual(['live wip', 0])
        await fixture.write('content/wip.md', post('Wip again', 'draft: true\n'))
        expect(await state()).toEqual([withDraft, 1])
        // Neither a file that stops parsing nor a deleted one is still a draft.
        await fixture.write('content/wip.md', '---\ntitle: [\n---\n')
        expect(await state()).toEqual(['live', 0])
        await fixture.write('content/wip.md', post('Wip back', 'draft: true\n'))
        expect(await state()).toEqual([withDraft, 1])
        await rm(join(fixture.dir, 'content/wip.md'))
        expect(await state()).toEqual(['live', 0])
      }
    )
  }

  fixtureTest('keeps the cached work of a draft it leaves out', async ({ fixture }) => {
    // Dev, build, dev: the build in the middle dropped the draft's entries as
    // unused, so whatever `ctx.cache()` had paid for was paid for again.
    await seed(
      fixture,
      CONFIG(`draft: doc => doc.draft,
  transform: async (doc, ctx) => ({ ...doc, at: await ctx.cache(doc.title, () => process.hrtime.bigint().toString()) })`)
    )
    const at = async (drafts: boolean) => {
      const { builder } = await build(fixture, { drafts })
      return builder.documentsOf('posts').find(d => d._meta.id === 'wip')?.['at']
    }
    const first = await at(true)
    expect(first).toBeTypeOf('string')
    expect(await at(false)).toBeUndefined()
    expect(await at(true)).toBe(first)
  })
})

describe('records from a loader', () => {
  const REMOTE = (records: string, options = ''): string => `${HEAD}
const posts = defineCollection({
  loader: { name: 'cms', load: () => ({ records: ${records} }) },
  schema: z.object({ title: z.string(), draft: z.boolean().optional() }),
  draft: doc => doc.draft, ${options}
})
export default defineConfig({ collections: { posts } })
`
  const LIVE = "{ id: 'live', digest: '1', data: { title: 'Live' } }"
  const WIP = "{ id: 'wip', digest: '2', data: { title: 'Wip', draft: true } }"
  const HALF = "{ id: 'half', digest: '3', data: { draft: true } }"

  fixtureTest('are drafts by the same rule', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      REMOTE(
        `[${LIVE}, ${WIP}, ${HALF}]`,
        'transform: async (doc, ctx) => ({ ...doc, beside: (await ctx.siblings()).length })'
      )
    )
    const builder = createBuilder({ root: fixture.dir })
    for (const _ of [1, 2]) {
      const result = await builder.build()
      expect(result.diagnostics).toEqual([])
      expect(result.drafts).toEqual({ found: 2, included: false })
      expect(builder.documentsOf('posts').map(d => [d._meta.id, d['beside']])).toEqual([
        ['live', 0]
      ])
    }
    const preview = await build(fixture, { drafts: true })
    expect(preview.ids).toEqual(['live', 'wip'])
    expect(preview.result.diagnostics.map(d => d.documentId)).toEqual(['half'])
  })

  fixtureTest('explain an empty singleton', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', REMOTE(`[${WIP}]`, 'single: true'))
    const { result } = await build(fixture)
    expect(result.diagnostics[0]).toMatchObject({
      code: 'CM_SINGLETON',
      hint: expect.stringContaining('Its document is a draft')
    })
  })
})

describe('the CLI', () => {
  async function cli(
    cwd: string,
    args: string[]
  ): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = []
    const err: string[] = []
    const stdout = process.stdout.write.bind(process.stdout)
    const stderr = process.stderr.write.bind(process.stderr)
    const before = process.cwd()
    process.chdir(cwd)
    process.stdout.write = (c: string | Uint8Array): boolean => (out.push(String(c)), true)
    process.stderr.write = (c: string | Uint8Array): boolean => (err.push(String(c)), true)
    try {
      return { code: await run(args), out: out.join(''), err: err.join('') }
    } finally {
      process.stdout.write = stdout
      process.stderr.write = stderr
      process.chdir(before)
    }
  }
  // eslint-disable-next-line no-control-regex
  const plain = (text: string): string => text.replace(/\u001b\[\d+m/g, '')

  fixtureTest('says what happened to the drafts', async ({ fixture }) => {
    await seed(fixture)
    const built = await cli(fixture.dir, ['build'])
    expect(plain(built.out)).toMatch(/built 1 document in 1 collection, 1 draft left out \(/)
    expect(built.err).toBe('')
    const preview = await cli(fixture.dir, ['build', '--drafts'])
    expect(plain(preview.out)).toMatch(/built 2 documents in 1 collection, including 1 draft \(/)
    const checked = await cli(fixture.dir, ['check'])
    expect(plain(checked.out)).toMatch(/checked 1 document in 1 collection, 1 draft left out \(/)
  })

  fixtureTest('names them under --verbose, and counts them in --json', async ({ fixture }) => {
    await seed(fixture)
    const verbose = await cli(fixture.dir, ['build', '-v'])
    expect(plain(verbose.err)).toContain('draft left out of "posts": wip')
    const json = await cli(fixture.dir, ['build', '--json'])
    expect(JSON.parse(json.out)).toMatchObject({ drafts: { found: 1, included: false } })
  })

  fixtureTest('says nothing about drafts when there are none', async ({ fixture }) => {
    await seed(fixture)
    await rm(join(fixture.dir, 'content/wip.md'))
    expect(plain((await cli(fixture.dir, ['build'])).out)).toMatch(/in 1 collection \(/)
  })

  fixtureTest('refuses a flag that a `--` made an argument', async ({ fixture }) => {
    await seed(fixture)
    const { code, err } = await cli(fixture.dir, ['build', '--', '--drafts'])
    expect(code).toBe(1)
    expect(plain(err)).toContain('`build` takes no argument, got "--drafts"')
    expect(plain(err)).toContain('Leave out the `--`')
    await expect(access(join(fixture.dir, '.contentmap'))).rejects.toThrow()
  })

  fixtureTest('does not publish a draft whose frontmatter is not closed', async ({ fixture }) => {
    await seed(fixture)
    await writeFile(join(fixture.dir, 'content/wip.md'), '---\ntitle: Wip\ndraft: true\n\nText\n')
    const { code, err } = await cli(fixture.dir, ['build'])
    expect(code).toBe(1)
    expect(plain(err)).toContain('The frontmatter opened with "---" is not closed')
    expect(plain(err)).toContain('Add a line with only "---"')
  })

  fixtureTest('refuses --drafts with --no-drafts', async ({ fixture }) => {
    await seed(fixture)
    const { code, err } = await cli(fixture.dir, ['build', '--drafts', '--no-drafts'])
    expect(code).toBe(1)
    expect(err).toContain('contradict each other')
    await expect(access(join(fixture.dir, '.contentmap'))).rejects.toThrow()
  })

  for (const [args, expected] of [
    [['dev'], /2 documents, including 1 draft/],
    [['dev', '--no-drafts'], /1 document, 1 draft left out/]
  ] as const) {
    fixtureTest(`\`${args.join(' ')}\` decides for itself`, async ({ fixture }) => {
      await seed(fixture)
      const stop = setInterval(() => process.emit('SIGTERM'), 50)
      try {
        const { err } = await cli(fixture.dir, [...args])
        expect(plain(err)).toMatch(expected)
      } finally {
        clearInterval(stop)
      }
    })
  }
})
