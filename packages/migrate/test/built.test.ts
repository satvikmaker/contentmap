import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createBuilder, formatDiagnostics } from '../../contentmap/src/index.ts'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { migrate, type MigrationResult, type Note, type SourceTool } from '../src/index.ts'

/**
 * Configs whose migration looked right and was not, built for real.
 *
 * Each one produced a config that parses and reads well. Only building it and
 * looking at the documents showed what was missing, so that is what these do.
 */
interface Built {
  result: MigrationResult
  config: string
  errors: number
  /** The build's diagnostics, for a readable failure. */
  report: string
  documents(collection: string): Record<string, unknown>[]
}

async function migrateAndBuild(
  fixture: Fixture,
  tool: SourceTool,
  source: string,
  files: Record<string, string>
): Promise<Built> {
  for (const [path, content] of Object.entries(files)) await fixture.write(path, content)
  const result = migrate(source, tool)
  await fixture.write('contentmap.config.ts', result.config)
  const builder = createBuilder({ root: fixture.dir })
  try {
    const built = await builder.build()
    return {
      result,
      config: result.config,
      errors: built.errors,
      report: `${formatDiagnostics(built)}\n${result.config}`,
      documents: collection => [...builder.documentsOf(collection)]
    }
  } finally {
    await builder.close()
  }
}

const note = (result: MigrationResult, where: string): Note | undefined =>
  result.notes.find(n => (n.collection ? `${n.collection}.${n.subject}` : n.subject) === where)

describe('velite schemas', () => {
  fixtureTest('renames `s` wherever it is velite’s, and nowhere else', async ({ fixture }) => {
    // Found by text, `s.`, it missed every chain prettier had broken after the
    // `s`, which left `s is not defined` on load, and it renamed a callback's
    // own `s` and the end of a sentence.
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
const link = s
  .string()
  .url()
  .optional()
export default defineConfig({
  collections: {
    posts: {
      name: 'Post',
      pattern: '*.md',
      schema: s.object({
        link,
        code: s
          .string()
          .regex(/^s.+$/, "it's a code, like s.one")
          .optional(),
        tags: s.string().transform(v => v.split(',').map(s => s.trim()))
      })
    }
  }
})
`,
      { 'content/a.md': '---\nlink: https://example.com\ncode: s1\ntags: x , y\n---\n' }
    )

    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([
      { link: 'https://example.com', code: 's1', tags: ['x', 'y'] }
    ])
    expect(built.config).toContain('"it\'s a code, like s.one"')
  })

  fixtureTest(
    'keeps the fields an `.extend()` adds to, not only the ones it adds',
    async ({ fixture }) => {
      // The first object literal found walking in from the end was taken for the
      // whole schema: the argument of `.extend()`, or the `{ message }` of a
      // `.refine()`. Every field of the object itself was gone, and unreported.
      const built = await migrateAndBuild(
        fixture,
        'velite',
        `import { defineConfig, s } from 'velite'
const base = s.object({ title: s.string(), draft: s.boolean().default(false) })
export default defineConfig({
  collections: {
    posts: {
      name: 'Post',
      pattern: 'posts/*.md',
      schema: base.extend({ author: s.string(), body: s.raw() })
    },
    events: {
      name: 'Event',
      pattern: 'events/*.yml',
      schema: s
        .object({ start: s.number(), end: s.number() })
        .refine(data => data.end > data.start, { message: 'ends before it starts', path: ['end'] })
    }
  }
})
`,
        {
          'content/posts/a.md': '---\ntitle: A\nauthor: Jo\n---\nBody\n',
          'content/events/launch.yml': 'start: 1\nend: 4\n'
        }
      )

      expect(built.errors, built.report).toBe(0)
      expect(built.documents('posts')).toMatchObject([
        { title: 'A', draft: false, author: 'Jo', body: 'Body' }
      ])
      expect(built.documents('events')).toMatchObject([{ start: 1, end: 4 }])
      // Still said, as it was for a refinement the shape was read through.
      expect(note(built.result, 'events.schema')?.message).toContain('.refine')
    }
  )

  fixtureTest('keeps what else is chained on the object', async ({ fixture }) => {
    // `.passthrough()`, `.merge()` and the rest were read through to the
    // object under them and dropped without a word.
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
const seo = s.object({ keywords: s.array(s.string()) })
export default defineConfig({
  collections: {
    pages: {
      name: 'Page',
      pattern: 'pages/*.yml',
      schema: s.object({ title: s.string(), body: s.mdx() }).passthrough()
    },
    posts: {
      name: 'Post',
      pattern: 'posts/*.yml',
      schema: s.object({ title: s.string() }).merge(seo)
    },
    tags: {
      name: 'Tag',
      pattern: 'tags/*.md',
      schema: s.object({ title: s.string() }).strict()
    }
  }
})
`,
      {
        'content/pages/a.yml': 'title: A\ncontent: text\nlayout: wide\n',
        'content/posts/b.yml': 'title: B\nkeywords: [x]\n',
        'content/tags/c.md': '---\ntitle: C\n---\nBody\n'
      }
    )

    expect(built.errors, built.report).toBe(0)
    expect(built.documents('pages')).toMatchObject([{ title: 'A', layout: 'wide' }])
    expect(built.documents('posts')).toMatchObject([{ title: 'B', keywords: ['x'] }])
    // `.strict()` cannot come along: it would refuse the body, which
    // contentmap validates with the rest of the document.
    expect(built.documents('tags')).toMatchObject([{ title: 'C' }])
    expect(note(built.result, 'tags.schema')?.hint).toContain('onUnknownField')
  })

  fixtureTest(
    'hands a chain on `s.isodate()` the string it was written for',
    async ({ fixture }) => {
      const built = await migrateAndBuild(
        fixture,
        'velite',
        `import { defineConfig, s } from 'velite'
const day = s.isodate().transform(d => d.slice(0, 10))
export default defineConfig({
  collections: {
    posts: {
      name: 'Post',
      pattern: '*.md',
      schema: s.object({
        date: s.isodate().optional(),
        day,
        year: s.isodate().refine(d => d.startsWith('20'), 'too old').transform(d => d.slice(0, 4)),
        seen: s.array(s.isodate().transform(d => d.length))
      })
    }
  }
})
`,
        {
          'content/a.md':
            '---\ndate: 2024-05-06\nday: 2024-05-06\nyear: 2024-05-06\nseen: [2024-05-06]\n---\n'
        }
      )
      expect(built.errors, built.report).toBe(0)
      expect(built.documents('posts')).toMatchObject([
        { date: new Date('2024-05-06'), day: '2024-05-06', year: '2024', seen: [24] }
      ])
    }
  )

  fixtureTest('fills `s.path()` in, as velite did', async ({ fixture }) => {
    // Nothing in the frontmatter holds the path: velite made it from the file.
    // As an optional string it was missing from every document, and each link
    // built from it went to `/undefined`.
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, defineCollection, s } from 'velite'
const common = { slug: s.path(), body: s.raw() }
const posts = defineCollection({
  name: 'Post',
  pattern: 'posts/**/*.md',
  schema: s.object({
    ...common,
    title: s.string(),
    file: s.path({ removeIndex: false }),
    parent: s.path({ removeIndex: false }).transform(p => p.split('/').slice(0, -1).join('/'))
  })
})
export default defineConfig({ collections: { posts } })
`,
      {
        'content/posts/a.md': '---\ntitle: A\n---\nText',
        'content/posts/guide/index.md': '---\ntitle: G\n---\nText'
      }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([
      { title: 'A', slug: 'posts/a', file: 'posts/a', parent: 'posts', body: 'Text' },
      { title: 'G', slug: 'posts/guide', file: 'posts/guide/index', parent: 'posts/guide' }
    ])
    expect(note(built.result, 'posts.slug (s.path)')?.message).toContain('filled in transform')
  })

  fixtureTest('runs a chain on `s.path()` with the path', async ({ fixture }) => {
    // Nothing in the frontmatter fills the field, so its function was called
    // with undefined, and a schema that throws stops the build.
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
const strip = (path: string) => path.replace(/^posts\\//, '')
export default defineConfig({
  collections: {
    posts: {
      name: 'Post',
      pattern: 'posts/*.md',
      schema: s.object({
        title: s.string(),
        slug: s.path().transform(strip),
        url: s
          .path()
          .transform(async path => '/' + path),
        raw: s.raw()
      })
    }
  }
})
`,
      { 'content/posts/a.md': '---\ntitle: A\n---\nBody\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([
      { title: 'A', slug: 'a', url: '/posts/a', raw: 'Body' }
    ])
    expect(note(built.result, 'posts.slug (s.path)')?.message).toContain('filled in transform')
  })

  fixtureTest('knows velite’s own `z` and `defineSchema`', async ({ fixture }) => {
    // `z` was reported as something the new config lacks, beside its import
    // of zod, and `defineSchema`, the documented way to share a schema, threw
    // on load. It only returns its argument.
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, defineSchema, z } from 'velite'
const icon = defineSchema(() => z.enum(['x', 'y']))
export default defineConfig({
  collections: {
    posts: { name: 'Post', pattern: '*.md', schema: z.object({ icon: icon().optional() }) }
  }
})
`,
      { 'content/a.md': '---\nicon: x\n---\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([{ icon: 'x' }])
    expect(built.result.notes.map(n => n.subject)).toEqual(['exclude', 'onValidationError'])
  })

  it('says when a custom schema reads what only velite passes', () => {
    // The recipe velite's own documentation gives for a last-modified field.
    // zod passes no `meta`, so it stopped the first build, unannounced.
    const result = migrate(
      `import { defineConfig, s } from 'velite'
const timestamp = () =>
  s
    .custom<string | undefined>(i => i === undefined || typeof i === 'string')
    .transform<string>(async (value, { meta, addIssue }) => value ?? meta.path)
export default defineConfig({
  collections: {
    posts: {
      name: 'Post',
      pattern: '*.md',
      schema: s.object({
        modified: timestamp(),
        length: s.any().transform((_, ctx) => ctx.meta.content.length),
        title: s.string().superRefine((value, ctx) => {
          if (value === '') ctx.addIssue({ code: 'custom', message: 'empty' })
        })
      })
    }
  }
})
`,
      'velite'
    )
    expect(note(result, 'timestamp')).toMatchObject({ kind: 'manual' })
    expect(note(result, 'timestamp')?.message).toContain('`meta`')
    expect(note(result, 'posts.length')).toMatchObject({ kind: 'manual' })
    // `addIssue` zod does have.
    expect(note(result, 'posts.title')).toBeUndefined()
  })
})

describe('computed options', () => {
  fixtureTest('keeps a velite pattern and root that are not literals', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
const ROOT = 'docs'
const PATTERN = ['posts/*.md', 'notes/*.md']
export default defineConfig({
  root: \`site/\${ROOT}\`,
  collections: {
    posts: { name: 'Post', pattern: PATTERN, schema: s.object({ title: s.string() }) }
  }
})
`,
      {
        'site/docs/posts/a.md': '---\ntitle: A\n---\n',
        'site/docs/notes/b.md': '---\ntitle: B\n---\n'
      }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts').map(doc => doc['title'])).toEqual(['B', 'A'])
  })

  fixtureTest('keeps a content-collections directory, include and exclude', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'content-collections',
      `import { defineCollection, defineConfig } from '@content-collections/core'
import { z } from 'zod'
const CONTENT = 'content'
const DRAFTS = '**/_*.md'
const posts = defineCollection({
  name: 'posts',
  directory: \`\${CONTENT}/posts\`,
  include: ['*', 'md'].join('.'),
  exclude: [DRAFTS, 'old/**'],
  schema: z.object({ title: z.string() })
})
export default defineConfig({ content: [posts] })
`,
      {
        'content/posts/a.md': '---\ntitle: A\n---\n',
        'content/posts/_b.md': '---\ntitle: B\n---\n'
      }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts').map(doc => doc['title'])).toEqual(['A'])
  })

  fixtureTest('brings along what the velite output block refers to', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
const isProd = process.env.NODE_ENV === 'production'
const ASSETS = 'public/static'
export default defineConfig({
  output: {
    data: '.velite',
    assets: ASSETS,
    base: isProd ? 'https://cdn.example.com/' : '/static/',
    clean: !isProd
  },
  collections: { posts: { name: 'Post', pattern: '*.md', schema: s.object({ title: s.string() }) } }
})
`,
      { 'content/a.md': '---\ntitle: A\n---\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.config).toContain("assetsBase: isProd ? 'https://cdn.example.com/' : '/static/'")
  })
})

describe('velite config options', () => {
  const config = (strict: string) => `import { defineConfig, s } from 'velite'
const isCI = process.env.VELITE_TEST_CI !== 'no'
export default defineConfig({
  strict: ${strict},
  collections: {
    posts: { name: 'Post', pattern: '*.md', schema: s.object({ title: s.string().max(3) }) }
  }
})
`
  const files = { 'content/a.md': '---\ntitle: Too long\n---\n' }

  fixtureTest('a strict velite build still fails on a violation', async ({ fixture }) => {
    // `strict` was never read, so a config that stopped the build on a schema
    // violation became one that published it with a warning.
    const literal = await migrateAndBuild(fixture, 'velite', config('true'), files)
    expect(literal.errors, literal.report).toBe(1)
    const computed = await migrateAndBuild(fixture, 'velite', config('isCI'), files)
    expect(computed.errors, computed.report).toBe(1)
    const lax = await migrateAndBuild(fixture, 'velite', config('false'), files)
    expect(lax.errors, lax.report).toBe(0)
  })

  fixtureTest('leaves out the files velite never read', async ({ fixture }) => {
    // velite skips a file whose name starts with an underscore and has no way
    // to turn that off, so it is how its users keep a draft off the site.
    // Nothing said so, and the first contentmap build published them. A
    // directory called `_later` it does read, checked against 0.4.0.
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
export default defineConfig({
  collections: {
    posts: { name: 'Post', pattern: '**/*.md', schema: s.object({ title: s.string() }) }
  }
})
`,
      {
        'content/a.md': '---\ntitle: A\n---\n',
        'content/_draft.md': '---\ntitle: Draft\n---\n',
        'content/_later/b.md': '---\ntitle: Later\n---\n'
      }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts').map(doc => doc['title'])).toEqual(['Later', 'A'])
  })
})

/**
 * velite bundles zod 3 and contentlayer has none, while the zod a migrated
 * project installs is 4, where a few of the same calls mean something else.
 */
describe('a date left blank', () => {
  // `updated:` with nothing after it is `null` in YAML, and `z.coerce.date()`
  // makes 1 January 1970 of that. The page said it was last changed then, and
  // neither the build nor the report said a word.
  const files = {
    'content/a.yaml': 'title: A\nupdated:\nseo: { on: }\n',
    'content/b.yaml': 'title: B\nupdated: 2024-01-02\n'
  }
  const pages = [
    { title: 'A', updated: null, seo: { on: null } },
    { title: 'B', updated: new Date('2024-01-02') }
  ]

  fixtureTest('is no date in a contentlayer project', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, defineNestedType, makeSource } from 'contentlayer2/source-files'
const Seo = defineNestedType(() => ({ name: 'Seo', fields: { on: { type: 'date' } } }))
const Page = defineDocumentType(() => ({
  name: 'Page', filePathPattern: '*.yaml', contentType: 'data',
  fields: {
    title: { type: 'string', required: true },
    updated: { type: 'date' },
    seo: { type: 'nested', of: Seo },
    date: { type: 'date', required: true, default: '2020-01-01' }
  },
  computedFields: { day: { type: 'string', resolve: doc => doc.updated?.slice(0, 10) } }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Page] })
`,
      files
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('pages')).toMatchObject(pages)
    expect(built.documents('pages').map(page => page['day'])).toEqual([undefined, '2024-01-02'])
    expect(note(built.result, 'pages.date')?.hint).toContain('1970')
    expect(note(built.result, 'pages.updated')?.hint).not.toContain('1970')
    // Any other blank field stops the build, which contentlayer let pass.
    expect(note(built.result, 'onValidationError')?.hint).toContain('left blank')
  })

  fixtureTest('is no date in a velite project', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
const on = s.isodate().optional()
export default defineConfig({
  collections: {
    pages: {
      name: 'Page',
      pattern: '*.yaml',
      schema: s.object({
        title: s.string(),
        updated: s
          .isodate()
          .optional(),
        seo: s.object({ on }).optional()
      })
    }
  }
})
`,
      files
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('pages')).toMatchObject(pages)
  })
})

describe('an unquoted date in a text field', () => {
  // velite and content-collections read YAML 1.2, where `date: 2024-01-02` is
  // text, and content-collections' own examples declare it `z.string()`. Here
  // it is a `Date`: the build failed on every document, and the report had
  // nothing about dates.
  const files = { 'content/a.yaml': 'date: 2024-01-02\n' }
  const sources = {
    velite: `import { defineConfig, s } from 'velite'
export default defineConfig({
  collections: { posts: { name: 'Post', pattern: '*.yaml', schema: s.object({ date: s.string() }) } }
})
`,
    'content-collections': `import { defineCollection, defineConfig } from '@content-collections/core'
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '*.yaml', parser: 'yaml', schema: z.object({ date: z.string() })
})
export default defineConfig({ content: [posts] })
`
  } as const

  for (const tool of ['velite', 'content-collections'] as const) {
    fixtureTest(`is in the report for ${tool}`, async ({ fixture }) => {
      const built = await migrateAndBuild(fixture, tool, sources[tool], files)
      expect(built.report).toContain('expected string, received Date')
      const found = note(built.result, 'dates')
      expect(found?.message).toContain('`date: 2024-01-02`')

      // What it suggests has to work.
      const schema = /`(z\.preprocess\(.+\))`/.exec(found?.hint ?? '')?.[1]
      await fixture.write('contentmap.config.ts', built.config.replace('z.string()', schema!))
      const builder = createBuilder({ root: fixture.dir })
      const result = await builder.build()
      expect(result.errors, formatDiagnostics(result)).toBe(0)
      expect(builder.documentsOf('posts')).toMatchObject([{ date: '2024-01-02' }])
      await builder.close()
    })
  }

  it('is left out when the schema has no text field', () => {
    const { notes } = migrate(sources.velite.replace('s.string()', 's.isodate()'), 'velite')
    expect(notes.some(each => each.subject === 'dates')).toBe(false)
  })
})

describe('under the zod a new project installs', () => {
  fixtureTest('a date default is a date', async ({ fixture }) => {
    const velite = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
const D = '2024-01-03'
const updated = s.isodate().default(D)
export default defineConfig({
  collections: {
    posts: {
      name: 'Post',
      pattern: '*.md',
      schema: s.object({
        date: s.isodate().default('2024-01-02'),
        made: s.isodate().default(() => new Date(0).toISOString()),
        updated
      })
    }
  }
})
`,
      { 'content/a.md': '---\ntitle: A\n---\n' }
    )
    expect(velite.errors, velite.report).toBe(0)
    expect(velite.documents('posts')).toMatchObject([
      { date: new Date('2024-01-02'), made: new Date(0), updated: new Date('2024-01-03') }
    ])

    const contentlayer = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const Post = defineDocumentType(() => ({
  name: 'Post',
  filePathPattern: '*.md',
  contentType: 'data',
  fields: { date: { type: 'date', default: '2020-01-01' } },
  computedFields: { year: { type: 'number', resolve: post => new Date(post.date).getUTCFullYear() } }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`,
      {}
    )
    expect(contentlayer.errors, contentlayer.report).toBe(0)
    expect(contentlayer.documents('posts')).toMatchObject([
      { date: new Date('2020-01-01'), year: 2020 }
    ])
  })

  it('says when an object’s own default no longer fills its fields', () => {
    // The old tools give `{ og: 'x' }` for a document without `seo`, zod 4 `{}`.
    // `.prefault()` is the old meaning, and zod 3 does not have it.
    const result = migrate(
      `import { defineConfig, s } from 'velite'
const seo = s.object({ og: s.string().default('x') }).default({})
export default defineConfig({
  collections: {
    posts: {
      name: 'Post',
      pattern: '*.md',
      schema: s.object({
        seo,
        nav: s.object({ order: s.number().default(1) }).optional().default({}),
        plain: s.object({ a: s.string() }).default({ a: 'b' })
      })
    }
  }
})
`,
      'velite'
    )
    const told = result.notes.filter(n => n.hint?.includes('.prefault('))
    expect(told.map(n => `${n.collection ?? ''}.${n.subject}`)).toEqual(['posts.nav', '.seo'])

    const contentlayer = migrate(
      `import { defineDocumentType, defineNestedType, makeSource } from 'contentlayer2/source-files'
const Seo = defineNestedType(() => ({
  name: 'Seo', fields: { noindex: { type: 'boolean', default: false } }
}))
const Post = defineDocumentType(() => ({
  name: 'Post', filePathPattern: '*.md', fields: { seo: { type: 'nested', of: Seo, default: {} } }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`,
      'contentlayer2'
    )
    expect(note(contentlayer, 'posts.seo')?.hint).toContain('.prefault(')
  })

  fixtureTest('a record given only its values still builds', async ({ fixture }) => {
    // zod 4 takes the key schema first, and before 4.4 requires it, so the
    // values were read as keys and the build stopped inside zod.
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
const links = s.record(s.string().url())
export default defineConfig({
  collections: {
    site: {
      name: 'Site',
      pattern: 'site.yml',
      single: true,
      schema: s.object({ links, counts: s.record(s.string(), s.number()) })
    }
  }
})
`,
      { 'content/site.yml': 'links: { x: https://x.com }\ncounts: { a: 1 }\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('site')).toMatchObject([
      { links: { x: 'https://x.com' }, counts: { a: 1 } }
    ])
  })
})

describe('configs written without the usual call', () => {
  fixtureTest('reads a velite config exported as a plain object', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { s, type UserConfig } from 'velite'
export default {
  root: 'docs',
  collections: { posts: { name: 'Post', pattern: '*.md', schema: s.object({ title: s.string() }) } }
} satisfies UserConfig
`,
      { 'docs/a.md': '---\ntitle: A\n---\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts').map(doc => doc['title'])).toEqual(['A'])
  })

  it('says when it found no collection at all', () => {
    // An empty config and a report whose only note was about validation.
    for (const [tool, source] of [
      ['velite', "import { defineConfig } from 'velite'\nexport default defineConfig(options)"],
      [
        'contentlayer2',
        "import { makeSource } from 'contentlayer2/source-files'\nexport default makeSource(options)"
      ],
      [
        'content-collections',
        "import { defineConfig } from '@content-collections/core'\nexport default defineConfig(options)"
      ]
    ] as const) {
      const result = migrate(`import { options } from './options'\n${source}\n`, tool)
      expect(result.collections, tool).toEqual([])
      expect(note(result, 'collections'), tool).toMatchObject({ kind: 'manual' })
    }
  })
})

describe('singletons', () => {
  const files = {
    'content/site.yaml': 'name: My Site\n',
    'content/posts/a.md': '---\ntitle: A\n---\n'
  }

  /** What the callback, written for the old tool, wrote once the build was done. */
  const written = async (fixture: Fixture, tool: SourceTool, source: string): Promise<unknown> => {
    const out = join(fixture.dir, 'out.json').replaceAll('\\', '/')
    const built = await migrateAndBuild(fixture, tool, source.replace('OUT', out), files)
    expect(built.errors, built.report).toBe(0)
    return JSON.parse(await fixture.read('out.json'))
  }

  fixtureTest('velite’s complete gets the document itself', async ({ fixture }) => {
    const out = await written(
      fixture,
      'velite',
      `import { writeFileSync } from 'node:fs'
import { defineConfig, s } from 'velite'
export default defineConfig({
  collections: {
    site: { name: 'Site', pattern: 'site.yaml', single: true, schema: s.object({ name: s.string() }) },
    posts: { name: 'Post', pattern: 'posts/*.md', schema: s.object({ title: s.string() }) }
  },
  complete: ({ site, posts }) => {
    writeFileSync('OUT', JSON.stringify([site.name, posts.length]))
  }
})
`
    )
    expect(out).toEqual(['My Site', 1])
  })

  fixtureTest('contentlayer’s importData names it in the singular', async ({ fixture }) => {
    // `SiteConfig` was exported as `siteConfig`, one document. The rebuilt
    // importData offered `allSiteConfigs`, an array, so the callback read
    // `name` of undefined after a build that had otherwise passed.
    const out = await written(
      fixture,
      'contentlayer2',
      `import { writeFileSync } from 'node:fs'
import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const SiteConfig = defineDocumentType(() => ({
  name: 'SiteConfig',
  filePathPattern: 'site.yaml',
  contentType: 'data',
  isSingleton: true,
  fields: { name: { type: 'string', required: true } }
}))
const Post = defineDocumentType(() => ({
  name: 'Post',
  filePathPattern: 'posts/*.md',
  contentType: 'data',
  fields: { title: { type: 'string', required: true } }
}))
export default makeSource({
  contentDirPath: 'content',
  documentTypes: [SiteConfig, Post],
  onSuccess: async importData => {
    const { siteConfig, allPosts, allDocuments } = await importData()
    writeFileSync('OUT', JSON.stringify([siteConfig.name, allPosts.length, allDocuments.length]))
  }
})
`
    )
    expect(out).toEqual(['My Site', 1, 2])
  })

  fixtureTest('content-collections’ singleton finds its file', async ({ fixture }) => {
    // `defineSingleton` takes `filePath`, not a directory and a pattern. It
    // was not read, so the config was refused for having neither.
    const out = await written(
      fixture,
      'content-collections',
      `import { writeFileSync } from 'node:fs'
import { defineConfig, defineSingleton } from '@content-collections/core'
import { z } from 'zod'
const DIR = 'content'
const site = defineSingleton({
  name: 'site',
  filePath: './content/site.yaml',
  parser: 'yaml',
  schema: z.object({ name: z.string() }),
  onSuccess: doc => {
    writeFileSync('OUT', JSON.stringify(doc.name))
  }
})
const computed = defineSingleton({
  name: 'computed',
  filePath: \`\${DIR}/site.yaml\`,
  parser: 'yaml',
  optional: true,
  schema: z.object({ name: z.string() })
})
export default defineConfig({ content: [site, computed] })
`
    )
    expect(out).toBe('My Site')
  })
})

describe('content-collections options that stay behind', () => {
  it('says so of a custom parser and a computed type name', () => {
    // Both were dropped without a word. The build then had no parser for the
    // files, or a wrong one, and a report that said there was nothing to do.
    const result = migrate(
      `import { defineCollection, defineConfig, defineParser } from '@content-collections/core'
import { z } from 'zod'
const kv = defineParser((content: string) => JSON.parse(content))
const TYPE = 'Entry'
const entries = defineCollection({
  name: 'entries', typeName: TYPE, directory: 'content', include: '*.kv', parser: kv,
  schema: z.object({ a: z.string() })
})
export default defineConfig({ content: [entries] })
`,
      'content-collections'
    )
    expect(note(result, 'entries.parser')).toMatchObject({ kind: 'manual' })
    expect(note(result, 'entries.parser')?.message).toContain('`kv`')
    expect(note(result, 'entries.typeName')?.message).toContain('`TYPE`')
  })

  it('says when the schema relied on `content` being added to it', () => {
    // content-collections puts the body in `content` whether the schema names
    // it or not, warning that it is deprecated. contentmap does not, so a
    // transform reading `doc.content` threw and a page reading it went blank.
    const collection = (name: string, schema: string, more = '') =>
      `const ${name} = defineCollection({ name: '${name}', directory: '${name}', include: '*.md', schema: ${schema}${more} })`
    const result = migrate(
      `import { defineCollection, defineConfig } from '@content-collections/core'
import { z } from 'zod'
import { shared } from './shared.ts'
const base = z.object({ title: z.string() })
${collection('posts', 'z.object({ title: z.string() })')}
${collection('notes', 'base.extend({ tag: z.string() })')}
${collection('declared', 'base.extend({ content: z.string() })')}
${collection('open', 'base.passthrough()')}
${collection('elsewhere', 'shared')}
${collection('spread', 'z.object({ ...shared, title: z.string() })')}
${collection('data', 'base', ", parser: 'yaml'")}
export default defineConfig({
  content: [posts, notes, declared, open, elsewhere, spread, data]
})
`,
      'content-collections'
    )
    const told = result.notes.filter(n => n.message.includes('does not declare `content`'))
    expect(told.map(n => n.collection)).toEqual(['posts', 'notes'])
  })

  fixtureTest('keeps a destructured document when the context is added', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'content-collections',
      `import { defineCollection, defineConfig } from '@content-collections/core'
import { z } from 'zod'
const schema = z.object({ title: z.string(), content: z.string() })
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '*.md', schema,
  transform: ({ content, ...post }) => ({ ...post, size: content.length, slug: post._meta.path })
})
const notes = defineCollection({
  name: 'notes', directory: 'content', include: '*.md', schema,
  transform({ content, ...note }) {
    return { ...note, size: content.length, slug: note._meta.path }
  }
})
export default defineConfig({ content: [posts, notes] })
`,
      { 'content/a.md': '---\ntitle: A\n---\nBody\n' }
    )
    expect(built.errors, built.report).toBe(0)
    for (const collection of ['posts', 'notes']) {
      expect(built.documents(collection)).toMatchObject([{ title: 'A', size: 4, slug: 'a' }])
      expect(built.documents(collection)[0]).not.toHaveProperty('content')
    }
  })

  fixtureTest('hands a helper the document with its `_meta`', async ({ fixture }) => {
    // The transform itself reads no `_meta`, so it was carried over as it
    // was, and `slugOf` read `path` of undefined on every document. The report
    // said only that the context object was not the same.
    await fixture.write('lib.ts', 'export const fileOf = (doc: any) => doc._meta.fileName\n')
    const built = await migrateAndBuild(
      fixture,
      'content-collections',
      `import { defineCollection, defineConfig } from '@content-collections/core'
import { z } from 'zod'
import { fileOf } from './lib.ts'
const slugOf = (doc: { _meta: { path: string } }) => '/' + doc._meta.path
function withSlug(doc: any) {
  return { ...doc, slug: slugOf(doc) }
}
const sizeOf = (doc: any) => doc.title.length
const schema = z.object({ title: z.string() })
const posts = defineCollection({
  name: 'posts', directory: 'posts', include: '*.yaml', parser: 'yaml', schema,
  transform: doc => withSlug(doc)
})
const notes = defineCollection({
  name: 'notes', directory: 'posts', include: '*.yaml', parser: 'yaml', schema,
  async transform({ title, ...rest }, { skip }) {
    if (title === '') return skip('empty')
    return { title, slug: slugOf(rest), file: fileOf(rest), all: ['x'].map(rest => rest) }
  }
})
const sizes = defineCollection({
  name: 'sizes', directory: 'posts', include: '*.yaml', parser: 'yaml', schema,
  transform: doc => ({ size: sizeOf(doc) })
})
export default defineConfig({ content: [posts, notes, sizes] })
`,
      { 'posts/a.yaml': 'title: Hello' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([{ title: 'Hello', slug: '/a' }])
    expect(built.documents('notes')).toMatchObject([{ slug: '/a', file: 'a.yaml', all: ['x'] }])
    expect(built.documents('sizes')).toMatchObject([{ size: 5 }])
    // Only for a helper that reads it, or one in a file that is not read here.
    expect(built.config).toContain('({ size: sizeOf(doc) })')
  })

  fixtureTest('reads `_meta.extension` without the dot, as it was', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'content-collections',
      `import { defineCollection, defineConfig } from '@content-collections/core'
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '*.{md,mdx}',
  schema: z.object({ title: z.string() }),
  transform: doc => ({ ...doc, mdx: doc._meta.extension === 'mdx', file: doc._meta.fileName })
})
export default defineConfig({ content: [posts] })
`,
      { 'content/a.md': '---\ntitle: A\n---\n', 'content/b.mdx': '---\ntitle: B\n---\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([
      { mdx: false, file: 'a.md' },
      { mdx: true, file: 'b.mdx' }
    ])
    // Two values differ, and code that has `_meta` whole is not rewritten.
    const hint = built.result.notes.find(n => n.message.startsWith('`_meta` was moved'))?.hint
    expect(hint).toContain('`extension`')
    expect(hint).toContain('`index`')
  })
})

describe('contentlayer', () => {
  fixtureTest('a field it cannot follow may be missing', async ({ fixture }) => {
    // It "accepts anything", the report says, and zod 4 refuses an object
    // without the key: every document that left the field out failed.
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
import { heroField } from './fields'
const Post = defineDocumentType(() => ({
  name: 'Post', filePathPattern: '*.yaml', contentType: 'data',
  fields: { title: { type: 'string', required: true }, hero: heroField }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`,
      { 'content/a.yaml': 'title: A\nhero: { src: x }\n', 'content/b.yaml': 'title: B\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([{ hero: { src: 'x' } }, { title: 'B' }])
    expect(note(built.result, 'posts.hero')?.message).toContain('accepts anything')
  })

  fixtureTest('keeps a pattern and a directory that are worked out', async ({ fixture }) => {
    // The pattern was left out, and the build stopped on a collection with no
    // `include`. The directory became `content`, whatever it had been.
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
import { join } from 'node:path'
const folder = 'posts'
const Post = defineDocumentType(() => ({
  name: 'Post', filePathPattern: \`\${folder}/**/*.yaml\`, contentType: 'data',
  fields: { title: { type: 'string', required: true } }
}))
export default makeSource({ contentDirPath: join('src', 'data'), documentTypes: [Post] })
`,
      { 'src/data/posts/a.yaml': 'title: A\n', 'src/data/pages/b.yaml': 'title: B\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([{ title: 'A' }])
    expect(built.documents('posts')).toHaveLength(1)
    expect(built.result.notes.filter(each => each.kind === 'manual')).toEqual([])

    // A name from inside the function would not be there to read.
    const { config, notes } = migrate(
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const Post = defineDocumentType(() => {
  const folder = 'posts'
  return { name: 'Post', filePathPattern: folder + '/*.md', fields: {} }
})
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`,
      'contentlayer2'
    )
    expect(config).not.toContain('folder')
    expect(notes.find(each => each.subject === 'filePathPattern')?.kind).toBe('manual')
  })

  fixtureTest('hands a resolver its dates as strings', async ({ fixture }) => {
    // contentlayer made an ISO string of every date before it ran a resolver.
    // The report said a resolver got a document of the shape contentlayer
    // gave it, and `doc.date.slice` was not a function.
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const day = doc => doc.date.slice(0, 10)
const Post = defineDocumentType(() => ({
  name: 'Post',
  filePathPattern: '*.yaml',
  contentType: 'data',
  fields: {
    date: { type: 'date', required: true },
    lastmod: { type: 'date' },
    'seen-on': { type: 'list', of: { type: 'date' } }
  },
  computedFields: {
    day: { type: 'string', resolve: day },
    seen: { type: 'json', resolve: ({ 'seen-on': on }) => (on ?? []).map(date => date.slice(0, 4)) },
    month: { type: 'string', resolve: post => post.date.slice(0, 7) },
    year: { type: 'number', resolve: post => new Date(post.date).getUTCFullYear() },
    modified: { type: 'string', resolve: post => post.lastmod || post.date },
    edited: { type: 'string', resolve: post => post.lastmod?.slice(0, 10) }
  }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`,
      {
        'content/a.yaml': 'date: 2024-05-06\nseen-on: [2023-01-02]\n',
        'content/b.yaml': 'date: 2024-05-06\nlastmod: 2024-06-07\n'
      }
    )
    expect(built.errors, built.report).toBe(0)
    const both = { day: '2024-05-06', month: '2024-05', year: 2024 }
    expect(built.documents('posts')).toMatchObject([
      { ...both, seen: ['2023'], modified: '2024-05-06T00:00:00.000Z', edited: undefined },
      { ...both, seen: [], modified: '2024-06-07T00:00:00.000Z', edited: '2024-06-07' }
    ])
    // The field itself is a `Date`, as the report says; what already took
    // either is left as it was written.
    expect(built.documents('posts')[0]!['date']).toBeInstanceOf(Date)
    expect(built.config).toContain('new Date(doc.date).getUTCFullYear()')
  })

  fixtureTest('a list of a document type holds references', async ({ fixture }) => {
    // `of: Person` is a list of ids when Person is a document type. Taken for
    // a nested type, it became a list of objects, and every document that
    // named its editors failed the build.
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const Person = defineDocumentType(() => ({
  name: 'Person', filePathPattern: 'people/*.json', contentType: 'data',
  fields: { name: { type: 'string', required: true } }
}))
const Post = defineDocumentType(() => ({
  name: 'Post', filePathPattern: 'posts/*.json', contentType: 'data',
  fields: { editors: { type: 'list', of: Person } }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post, Person] })
`,
      {
        'content/people/ann.json': '{ "name": "Ann" }',
        'content/posts/a.json': '{ "editors": ["people/ann.json"] }'
      }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([{ editors: ['people/ann.json'] }])
    expect(note(built.result, 'posts.editors[]')?.message).toContain('referenced id')
  })

  fixtureTest(
    'a resolver with its own `doc` inside still reads the document',
    async ({ fixture }) => {
      // The document parameter is renamed to `doc` when a resolver is inlined,
      // and here an inner function already had that name.
      const built = await migrateAndBuild(
        fixture,
        'contentlayer2',
        `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const Post = defineDocumentType(() => ({
  name: 'Post',
  filePathPattern: '*.md',
  contentType: 'data',
  fields: { title: { type: 'string', required: true }, media: { type: 'json' } },
  computedFields: {
    alts: { type: 'json', resolve: post => post.media.map(doc => \`\${doc.title} in \${post.title}\`) },
    paths: { type: 'json', resolve: post => post.media.map(ctx => ctx.title + post._raw.flattenedPath) }
  }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`,
        { 'content/a.md': '---\ntitle: Post\nmedia: [{ title: Cat }]\n---\n' }
      )
      expect(built.errors, built.report).toBe(0)
      expect(built.documents('posts')).toMatchObject([{ alts: ['Cat in Post'], paths: ['Cata'] }])
    }
  )

  fixtureTest('keeps the data of a nested type it cannot follow', async ({ fixture }) => {
    // Fields imported from another file became `z.object({})`, which strips
    // what it is given: `cta` was `{}` on every page, and the report silent.
    await fixture.write(
      'fields.mjs',
      "export const cta = { label: { type: 'string' } }\nexport const more = []\n"
    )
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, defineNestedType, makeSource } from 'contentlayer2/source-files'
import { cta, more, Quote } from './fields.mjs'
const Cta = defineNestedType(() => ({ name: 'Cta', fields: cta }))
const Image = defineNestedType(() => ({ name: 'Image', fields: { src: { type: 'string', required: true } } }))
const Page = defineDocumentType(() => ({
  name: 'Page',
  filePathPattern: '*.md',
  contentType: 'data',
  fields: {
    cta: { type: 'nested', of: Cta },
    blocks: { type: 'list', of: [Image, Quote, ...more] }
  }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Page] })
`,
      {
        'content/a.md':
          '---\ncta: { label: Buy }\nblocks: [{ type: Image, src: /a.png }, { type: Quote, text: Hi }]\n---\n'
      }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('pages')).toMatchObject([
      {
        cta: { label: 'Buy' },
        blocks: [
          { type: 'Image', src: '/a.png' },
          { type: 'Quote', text: 'Hi' }
        ]
      }
    ])
    expect(note(built.result, 'pages.cta')).toMatchObject({ kind: 'manual' })
    const blocks = built.result.notes.filter(n => n.subject === 'blocks').map(n => n.message)
    expect(blocks).toHaveLength(2)
    expect(blocks.join()).toContain('`Quote`')
    expect(blocks.join()).toContain('`...more`')
  })

  fixtureTest('tells a mixed list apart by the field the config names', async ({ fixture }) => {
    // `typeFieldName` renames it for the whole config and `typeField` for one
    // list. The schema asked for `type` regardless, so no such list validated.
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, defineNestedType, makeSource } from 'contentlayer2/source-files'
const Image = defineNestedType(() => ({ name: 'Image', fields: { src: { type: 'string', required: true } } }))
const Video = defineNestedType(() => ({ name: 'Video', fields: { url: { type: 'string', required: true } } }))
const Page = defineDocumentType(() => ({
  name: 'Page',
  filePathPattern: '*.md',
  contentType: 'data',
  fields: {
    media: { type: 'list', of: [Image, Video] },
    blocks: { type: 'list', of: [Image, Video], typeField: 'block' }
  }
}))
export default makeSource({
  contentDirPath: 'content',
  documentTypes: [Page],
  fieldOptions: { typeFieldName: 'kind', bodyFieldName: 'body' }
})
`,
      {
        'content/a.md':
          '---\nmedia: [{ kind: Image, src: /a.png }]\nblocks: [{ block: Video, url: /b.mp4 }]\n---\n'
      }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('pages')).toMatchObject([
      { media: [{ kind: 'Image', src: '/a.png' }], blocks: [{ block: 'Video', url: '/b.mp4' }] }
    ])
  })

  fixtureTest('reads a list that contentlayer wrapped in `_array`', async ({ fixture }) => {
    // Checked against contentlayer2 0.5.8: in `resolve` a list field has no
    // `.map()`, only `_array`. Left alone, `?? []` made every list empty.
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const first = doc => doc.tags._array[0]
const Post = defineDocumentType(() => ({
  name: 'Post',
  filePathPattern: '*.md',
  contentType: 'data',
  fields: { tags: { type: 'list', of: { type: 'string' } } },
  computedFields: {
    slugs: { type: 'json', resolve: post => (post.tags?._array ?? []).map(tag => tag.toLowerCase()) },
    chained: { type: 'json', resolve: post => post.tags?._array.map(tag => tag + '!') ?? null },
    block: { type: 'json', resolve: post => { return { all: post.tags?._array?.length ?? 0 } } },
    first: { type: 'json', resolve: post => (post.tags ? first(post) : null) }
  }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`,
      { 'content/a.md': '---\ntags: [X, Y]\n---\n', 'content/b.md': '---\n---\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([
      { slugs: ['x', 'y'], chained: ['X!', 'Y!'], block: { all: 2 }, first: 'X' },
      { slugs: [], chained: null, block: { all: 0 }, first: null }
    ])
  })

  fixtureTest('does not read node_modules from the project root', async ({ fixture }) => {
    // contentlayer leaves it out unless told otherwise; a plain glob does not.
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const Post = defineDocumentType(() => ({
  name: 'Post',
  filePathPattern: '**/*.md',
  contentType: 'data',
  fields: { title: { type: 'string', required: true } }
}))
export default makeSource({ contentDirPath: './', documentTypes: [Post] })
`,
      { 'posts/a.md': '---\ntitle: A\n---\n', 'node_modules/pkg/README.md': '# A package\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts').map(doc => doc['title'])).toEqual(['A'])
  })
})

describe('options that arrive through a spread', () => {
  // Fields were read through a spread and nothing else was. `...base` on the
  // config lost `strict: true`, so a build that failed on bad content began to
  // publish it; a shared `include` or `required: true` went the same way, and
  // the report had not a word on any of it.
  const files = {
    'data/posts/a.yaml': 'title: A\nsub: x\n',
    'data/posts/_draft.yaml': 'title: D\nsub: x\n',
    'data/pages/a.yaml': 'title: P\n'
  }

  fixtureTest('are kept from a velite config', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, defineCollection, s } from 'velite'
import { shared } from './shared'
const paths = { data: '.generated' }
const base = { root: 'data', strict: true, output: { ...paths, clean: true } }
const yaml = { pattern: 'none', schema: s.object({ title: s.string() }) }
const posts = defineCollection({ ...yaml, ...shared, name: 'Post', pattern: 'posts/*.yaml' })
export default defineConfig({ ...base, collections: { posts } })
`,
      files
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([{ title: 'A' }])
    expect(built.config).not.toContain('onValidationError')
    expect(built.config).toContain("output: { dir: '.generated', clean: true }")
    expect(note(built.result, 'output')).toBeUndefined()
    // What cannot be followed is named.
    expect(note(built.result, 'posts.options')?.message).toContain('`...shared`')
  })

  fixtureTest('are kept from a contentlayer config', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
import { shared } from './shared'
const text = { type: 'string', required: true } as const
const data = { contentType: 'data', fields: { title: { ...text } } } as const
const Post = defineDocumentType(() => ({
  ...data, name: 'Post', filePathPattern: 'posts/*.yaml',
  fields: { ...data.fields, sub: { ...text }, other: { ...shared.text } }
}))
const Page = defineDocumentType(() => ({ ...data, ...shared, name: 'Page', filePathPattern: 'pages/*.yaml' }))
const base = { contentDirPath: 'data', onExtraFieldData: 'fail' } as const
export default makeSource({ ...base, ...shared, documentTypes: [Post, Page] })
`,
      files
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('pages')).toMatchObject([{ title: 'P', type: 'Page' }])
    expect(built.config).toContain('sub: z.string(),')
    expect(built.config).toContain("onUnknownField: 'fail'")
    expect(note(built.result, 'options')?.message).toContain('`...shared`')
    expect(note(built.result, 'pages.options')?.message).toContain('`...shared`')
    // Without its type, it was taken for optional text.
    expect(note(built.result, 'posts.other')?.message).toContain('accepts anything')
  })

  fixtureTest('are kept from a content-collections config', async ({ fixture }) => {
    const built = await migrateAndBuild(
      fixture,
      'content-collections',
      `import { defineConfig, defineCollection } from '@content-collections/core'
import { z } from 'zod'
import { shared } from './shared'
const yaml = {
  include: '*.yaml', exclude: '_*.yaml', parser: 'yaml',
  transform: (doc: any) => ({ ...doc, slug: doc._meta.path })
} as const
const schema = z.object({ title: z.string() })
const posts = defineCollection({ ...yaml, ...shared, name: 'posts', directory: 'data/posts', schema })
const base = { content: [posts] }
export default defineConfig({ ...base, ...shared })
`,
      files
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([{ title: 'A', slug: 'a' }])
    expect(built.documents('posts')).toHaveLength(1)
    expect(note(built.result, 'options')?.message).toContain('`...shared`')
    expect(note(built.result, 'posts.options')?.message).toContain('`...shared`')
  })
})

describe('what the report says was there', () => {
  it('says that a nested contentlayer object loses its `type`', () => {
    // contentlayer put `type: 'Seo'` on the object itself, so a component
    // choosing by `block.type` found nothing, and the report was silent.
    const from = (fields: string) =>
      migrate(
        `import { defineDocumentType, defineNestedType, makeSource } from 'contentlayer2/source-files'
const Seo = defineNestedType(() => ({ name: 'Seo', fields: { title: { type: 'string' } } }))
const Link = defineNestedType(() => ({ name: 'Link', fields: { href: { type: 'string' } } }))
const Post = defineDocumentType(() => ({ name: 'Post', filePathPattern: '*.md', fields: { ${fields} } }))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`,
        'contentlayer2'
      ).notes.filter(each => each.subject === 'nested types')

    const told = from(`seo: { type: 'nested', of: Seo }, links: { type: 'list', of: Link }`)
    expect(told).toHaveLength(1)
    expect(told[0]?.collection).toBe('posts')
    expect(told[0]?.message).toContain('`Seo`, `Link`')
    // A mixed list keeps it: its files carry it, and the schema reads it.
    expect(from(`blocks: { type: 'list', of: [Seo, Link] }`)).toEqual([])
    expect(from(`title: { type: 'string' }`)).toEqual([])
  })

  it('does not say a parser of one’s own added `content`', () => {
    // Only a parser with `hasContent` does. For any other, the report asked
    // for a field the files never had, and with the older function schema that
    // field was added, and failed every document.
    const from = (parser: string) =>
      migrate(
        `import { defineCollection, defineConfig, defineParser } from '@content-collections/core'
import { z } from 'zod'
const ini = defineParser(text => Object.fromEntries(text.split('\\n').map(line => line.split('='))))
const book = defineParser({ hasContent: true, parse: text => ({ content: text }) })
const a = defineCollection({ name: 'a', directory: 'a', include: '*', parser: ${parser}, schema: z.object({ n: z.string() }) })
const b = defineCollection({ name: 'b', directory: 'b', include: '*', parser: ${parser}, schema: z => ({ n: z.string() }) })
export default defineConfig({ content: [a, b] })
`,
        'content-collections'
      )
    expect(from('ini').notes.some(each => each.message.includes('`content`'))).toBe(false)
    expect(from('ini').config).not.toContain('content: z.string()')
    expect(from('book').notes.some(each => each.message.includes('`content`'))).toBe(true)
    expect(from('book').config).toContain('content: z.string()')
  })

  it('names the checks `s.slug()` made', () => {
    // A slug used twice, or one of the reserved ones, was refused. It is not
    // now, and "contentmap derives a slug for you" did not say so.
    const { notes } = migrate(
      `import { defineConfig, s } from 'velite'
export default defineConfig({
  collections: { posts: { name: 'P', pattern: '*.md', schema: s.object({ slug: s.slug('post', ['admin']) }) } }
})
`,
      'velite'
    )
    const hint = notes.find(each => each.subject === 'slug (s.slug)')?.hint
    expect(hint).toContain('unique')
    expect(hint).toContain('reserved')
  })
})

describe('a collection named with a reserved word', () => {
  fixtureTest('is renamed, whichever word it is', async ({ fixture }) => {
    // The list had 17 of the words contentmap refuses. `const static = …`
    // does not parse, and nothing in the report said to rename it.
    const words = ['static', 'package', 'public', 'case', 'enum', 'arguments', 'undefined']
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
const schema = s.object({ title: s.string() })
export default defineConfig({
  collections: { ${words.map(word => `${word}: { name: 'T${word}', pattern: '${word}/*.yaml', schema }`).join(', ')} }
})
`,
      Object.fromEntries(words.map(word => [`content/${word}/a.yaml`, `title: ${word}\n`]))
    )
    expect(built.errors, built.report).toBe(0)
    for (const word of words) {
      expect(built.documents(`${word}_`)).toMatchObject([{ title: word }])
      expect(note(built.result, `${word}.name`)?.message).toContain(`\`${word}_\``)
    }
  })
})

describe('statements that run when the config loads', () => {
  fixtureTest('come along, with what they need', async ({ fixture }) => {
    // The usual way to set up dayjs. Only declarations something referred to
    // were carried, so the import of the plugin and the call were both lost.
    await fixture.write(
      'dates.mjs',
      `export const dates = { extend: plugin => plugin(dates) }
export const utc = target => { target.utc = value => 'utc ' + value }
`
    )
    const built = await migrateAndBuild(
      fixture,
      'contentlayer2',
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
import { dates, utc } from './dates.mjs'

// Every date is in UTC.
dates.extend(utc)

const Post = defineDocumentType(() => ({
  name: 'Post',
  filePathPattern: '*.md',
  contentType: 'data',
  fields: { title: { type: 'string', required: true } },
  computedFields: { day: { type: 'string', resolve: post => dates.utc(post.title) } }
}))
console.log(Post.name)
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`,
      { 'content/a.md': '---\ntitle: Monday\n---\n' }
    )
    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([{ day: 'utc Monday' }])
    expect(built.config).toContain('// Every date is in UTC.\ndates.extend(utc)')
    // One that uses a definition this rewrote cannot come, and says so.
    expect(built.config).not.toContain('console.log')
    expect(note(built.result, 'config')?.message).toContain('console.log(Post.name)')
  })
})
