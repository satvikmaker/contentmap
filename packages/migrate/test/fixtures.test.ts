import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { migrate, type MigrationResult, type Note, type SourceTool } from '../src/index.ts'

/**
 * One fixture per pattern real configs use.
 *
 * Written for this suite rather than copied from any project: each isolates one
 * thing a real config did that the codemod once got wrong, so a failure names
 * the pattern. `scripts/verify-migrate.mjs` builds every one of them for real
 * and compares the documents with the fixture's `expected.json`; these tests
 * pin the generated text and the report.
 */
const FIXTURES = resolve(import.meta.dirname, 'fixtures')

const CONFIG_FILES: [string, SourceTool][] = [
  ['contentlayer.config.ts', 'contentlayer2'],
  ['velite.config.ts', 'velite'],
  ['content-collections.ts', 'content-collections']
]

function fixture(name: string, outFile?: string): MigrationResult {
  for (const [file, tool] of CONFIG_FILES) {
    const path = join(FIXTURES, name, file)
    if (!existsSync(path)) continue
    return migrate(readFileSync(path, 'utf8'), tool, path, outFile === undefined ? {} : { outFile })
  }
  throw new Error(`fixture "${name}" has no config`)
}

const note = (result: MigrationResult, where: string): Note | undefined =>
  result.notes.find(n => (n.collection ? `${n.collection}.${n.subject}` : n.subject) === where)

describe('shared computed fields', () => {
  const result = fixture('shared-computed-fields')

  it('follows a spread into the computed fields it holds', () => {
    // The spread was skipped without a word: on the first real config this
    // codemod saw, five of six computed fields vanished.
    for (const field of ['slug', 'path', 'url']) {
      expect(note(result, `posts.computedFields.${field}`), field).toBeDefined()
    }
    expect(result.config).toContain("slug: ctx.meta.path.replace(/^.+?\\//, '')")
    expect(result.config).toContain('url: `/blog/${ctx.meta.path}`')
  })

  it('follows a shorthand to the const it names', () => {
    const pages = result.config.slice(result.config.indexOf('const pages'))
    expect(pages).toContain('slug: ctx.meta.path')
    expect(pages).toContain('path: ctx.meta.path')
  })

  it('inlines the shared object instead of carrying it, type and all', () => {
    expect(result.config).not.toContain('ComputedFields')
    expect(result.notes.filter(n => n.kind === 'manual')).toEqual([])
  })

  it('carries contentlayer’s type field onto every document', () => {
    // A migrated starter's search index was identical to contentlayer's but
    // for this one field, which its pages and its index both read.
    expect(result.config).toContain("type: 'Post',")
    expect(result.config).toContain("type: 'Page',")
    expect(note(result, 'posts.type')?.message).toContain("type: 'Post'")
  })
})

describe('shared fields', () => {
  it('follows spreads, shorthands and named definitions', () => {
    const { config } = fixture('shared-fields')
    expect(config).toContain('title: z.string(),')
    expect(config).toContain('draft: z.boolean().default(false),')
    expect(config).toContain('summary: z.string().optional()')
  })
})

describe('carried code', () => {
  const result = fixture('carried-code')

  it('imports what the moved code uses, and only that', () => {
    expect(result.config).toContain("import { basename } from 'node:path'")
    expect(result.config).toContain("import * as nodePath from 'node:path'")
    expect(result.config).toContain("import countWords from './lib/words.mjs'")
    expect(result.config).toContain("import { SITE } from './lib/site.mjs'")
    expect(result.config).not.toContain('Unused')
    expect(result.config).not.toContain('unused')
  })

  it('carries the declarations it needs, with their comments', () => {
    // `base` needs `SITE`, which nothing in a resolver names directly.
    expect(result.config).toContain(
      '// Every link is built from this.\nconst base = `${SITE}/content`'
    )
    expect(result.config).toContain('function titleCase(input: string): string {')
  })

  it('re-points relative imports when the config is written somewhere else', () => {
    const elsewhere = join(FIXTURES, 'carried-code', 'config', 'contentmap.config.ts')
    const { config } = fixture('carried-code', elsewhere)
    expect(config).toContain("import countWords from '../lib/words.mjs'")
    expect(config).toContain("import { basename } from 'node:path'")
  })
})

describe('plurals', () => {
  it('carries the type field onto data documents too, as the report says', () => {
    // The report said every document carries `type: 'Person'`, but a data
    // type with no computed fields got no transform at all, so nothing put
    // it there. Code reading `doc.type` saw undefined.
    const result = fixture('plurals')
    const people = result.config.slice(result.config.indexOf('const people'))
    expect(note(result, 'people.type')?.message).toContain("type: 'Person'")
    expect(people.slice(0, people.indexOf('})\n'))).toContain("type: 'Person'")
  })

  it('names each collection the way contentlayer named its export', () => {
    // allAuthors, allPeople, allCategories, allSeries, allPosts.
    expect(fixture('plurals').collections).toEqual([
      'authors',
      'people',
      'categories',
      'series',
      'posts'
    ])
  })
})

describe('dates', () => {
  it('reports every field that turns from a string into a Date', () => {
    const result = fixture('dates')
    for (const field of ['date', 'updated', 'reminders[]']) {
      const found = note(result, `events.${field}`)
      expect(found?.message, field).toContain('`Date`')
      expect(found?.hint, field).toContain('z.coerce.date().transform(d => d.toISOString())')
    }
  })
})

describe('mdx', () => {
  const result = fixture('mdx')

  it('wires MDX up with the same plugins', () => {
    expect(result.config).toContain("import { mdx } from '@contentmap/mdx'")
    expect(result.config).toContain("import remarkShout from './lib/remark-shout.mjs'")
    expect(result.config).toContain("compat: 'mdx-bundler'")
    expect(result.config).toContain('remarkPlugins: [remarkShout]')
    expect(result.config).toContain("rehypePlugins: [[rehypeMark, { className: 'marked' }]]")
    expect(result.install).toContain('@contentmap/mdx')
  })

  it('rebuilds body.code, and rewrites a resolver that reads it', () => {
    expect(result.config).toContain('const body = { raw: ctx.body, code: await ctx.mdx() }')
    expect(result.config).toContain('compiled: body.code.length > 0')
  })

  it('says what replaces useMDXComponent, which the Remove step uninstalls', () => {
    // The note said `useMDXComponent(post.body.code)` "keeps working". It comes
    // from next-contentlayer2, and the same run tells the user to `npm rm` it:
    // following both instructions broke every MDX page.
    const hint = note(result, 'posts.body')?.hint ?? ''
    expect(hint).not.toContain('keeps working')
    expect(hint).toContain('next-contentlayer2')
    expect(hint).toContain('getMDXComponent` from `mdx-bundler/client`')
    expect(hint).toContain('`run()` from @mdx-js/mdx')
    // Neither is a dependency of a contentlayer project; mdx-bundler came
    // with contentlayer2 and goes when it is uninstalled.
    expect(hint).toContain('`npm i mdx-bundler`')
    expect(hint).toContain('`npm i @mdx-js/mdx`')
  })

  it('says what it dropped', () => {
    expect(note(result, 'mdx.cwd')?.message).toBe('dropped')
    expect(result.config).not.toContain('process.cwd')
  })
})

describe('markdown', () => {
  it('renders with the pipeline contentlayer ran', () => {
    const result = fixture('markdown')
    expect(result.config).toContain("import { unifiedRenderer } from '@contentmap/unified'")
    expect(result.config).toContain('gfm: false')
    expect(result.config).toContain('headingIds: false')
    expect(result.config).toContain('remarkPlugins: [remarkShout]')
    expect(result.config).toContain('const body = { raw: ctx.body, html: await ctx.markdown() }')
    expect(result.install).toContain('@contentmap/unified')
  })
})

describe('resolver forms', () => {
  const result = fixture('resolver-forms')

  it('calls what it cannot inline, with the shape it was written for', () => {
    expect(result.config).toContain('const legacy = {')
    expect(result.config).toContain('named: await slugOf(legacy)')
    expect(result.config).toContain('method: await (function (doc) {')
    for (const field of ['block', 'method', 'named', 'destructured', 'whole']) {
      expect(note(result, `notes.computedFields.${field}`)?.message, field).toContain(
        'called as written'
      )
    }
  })

  it('inlines the rest, with exact rewrites', () => {
    expect(result.config).toContain("kind: 'Note'")
    expect(result.config).toContain('id: ctx.meta.filePath')
    expect(result.config).toContain('folder: ctx.meta.directory')
  })

  it('makes the transform async when an inlined resolver awaits', () => {
    // A data collection has no body to await, so nothing else would.
    expect(result.config).toContain('transform: async (doc, ctx) => {')
    expect(result.config).toContain('later: (await Promise.resolve(doc.title)).toLowerCase()')
  })

  it('carries the functions the called resolvers use', () => {
    expect(result.config).toContain('function slugOf(doc) {')
    expect(result.config).toContain('function describe(doc) {')
  })
})

describe('unfollowable', () => {
  const result = fixture('unfollowable')

  it('names everything it could not follow, instead of dropping it quietly', () => {
    const manual = result.notes
      .filter(n => n.kind === 'manual')
      .map(n => n.message)
      .join('\n')
    expect(manual).toContain('`...sharedFields`')
    expect(manual).toContain('`...makeComputed()`')
    expect(manual).toContain('[key]')
  })

  it('keeps everything it could follow', () => {
    expect(result.config).toContain('title: z.string()')
    expect(result.config).toContain('kept: doc.title')
  })
})

describe('nested types', () => {
  const result = fixture('nested-types')

  it('inlines nested types as objects', () => {
    expect(result.config).toContain('location: z.object({ lat: z.number(), lng: z.number() })')
    expect(result.config).toContain("tags: z.array(z.enum(['a', 'b'])).optional()")
    expect(result.config).toContain(
      'stops: z.array(z.object({ lat: z.number(), lng: z.number() })).optional()'
    )
  })

  it('tells the members of a mixed list apart by type, as contentlayer did', () => {
    expect(result.config).toContain("z.object({ type: z.literal('Image'), src: z.string() })")
    expect(result.config).toContain("z.object({ type: z.literal('Video'), url: z.string() })")
    expect(result.config).toContain('media: z.array(z.union([')
  })
})

describe('source options', () => {
  const result = fixture('options')

  it('translates the policies that have an equivalent', () => {
    expect(result.config).toContain("onValidationError: 'skip'")
    expect(result.config).toContain("onUnknownField: 'ignore'")
    expect(result.config).toContain("exclude: ['drafts', 'drafts/**']")
  })

  it('honours renamed body and type fields', () => {
    expect(result.config).toContain('article: body')
    expect(result.config).toContain("label: `${'Post'}:${body.raw.trim().length}`")
  })

  it('mentions every option it did not carry', () => {
    for (const subject of ['disableImportAliasWarning', 'date', 'somethingElse']) {
      expect(note(result, subject), subject).toBeDefined()
    }
  })
})

describe('validation policies', () => {
  it("maps contentlayer's quiet skip onto contentmap's", () => {
    // `'skip-ignore'` is one of the three values contentlayer2's types allow.
    // The table mapped `'skip'`, which is not one of them, so this was
    // reported as having no equivalent and the build fell back to failing.
    const result = fixture('skip-ignore')
    expect(result.config).toContain("onValidationError: 'ignore'")
    expect(note(result, 'onMissingOrIncompatibleData')?.message).toBe(
      "`'skip-ignore'` became `onValidationError: 'ignore'`"
    )
  })

  it('maps every value contentlayer accepts', () => {
    const source = (value: string) =>
      readFileSync(join(FIXTURES, 'skip-ignore', 'contentlayer.config.ts'), 'utf8').replace(
        "'skip-ignore'",
        `'${value}'`
      )
    const policy = (value: string) =>
      migrate(source(value), 'contentlayer2').config.match(/onValidationError: '(\w+)'/)?.[1]
    expect(policy('skip-warn')).toBe('skip')
    expect(policy('skip-ignore')).toBe('ignore')
    // `fail` is contentmap's default, so nothing needs writing.
    expect(policy('fail')).toBeUndefined()
  })

  it('maps a value contentlayer does not declare the way contentlayer runs it', () => {
    // contentlayer2 fails only on 'fail' and is quiet only on 'skip-ignore';
    // anything else, `'skip'` included, printed the problem and skipped the
    // document. It fell back to contentmap's default, failing the build.
    const result = migrate(
      readFileSync(join(FIXTURES, 'skip-ignore', 'contentlayer.config.ts'), 'utf8').replace(
        "'skip-ignore'",
        "'skip'"
      ),
      'contentlayer2'
    )
    expect(result.config).toContain("onValidationError: 'skip'")
    expect(note(result, 'onMissingOrIncompatibleData')?.message).toContain(
      "treats as `'skip-warn'`"
    )
  })
})

describe('velite spreads', () => {
  const result = fixture('velite-spreads')

  it('follows spreads among the collections and inside the schema', () => {
    expect(result.collections).toEqual(['posts', 'notes'])
    expect(result.config).toContain('tags: z.array(tag).optional()')
  })

  it('carries a shared schema fragment across as zod', () => {
    expect(result.config).toContain('const tag = z.string().max(20)')
    expect(result.config).not.toContain('velite')
  })
})

describe('velite helpers', () => {
  const result = fixture('velite-helpers')
  const schema = result.config.slice(0, result.config.indexOf('transform:'))
  const field = (name: string): string | undefined =>
    schema.match(new RegExp(`^ {4}${name}: (.+?),?$`, 'm'))?.[1]

  it('replaces helpers nested inside zod, rather than renaming them to zod', () => {
    // `s.array(s.image())` became `z.array(z.image())`. zod has no `image`,
    // so the config threw on load, and the report said nothing about it.
    expect(result.config).not.toMatch(/z\.(?:image|isodate|raw|unique)\(/)
    expect(field('gallery')).toBe('z.array(z.string()).optional()')
    expect(field('seo')).toBe('z.object({ og: z.string(), published: z.coerce.date() }).optional()')
    expect(note(result, 'posts.gallery (s.image)')?.kind).toBe('manual')
    expect(note(result, 'posts.seo (s.isodate)')?.kind).toBe('review')
  })

  it('replaces helpers in fragments declared outside the schema', () => {
    // Carried over by renaming `s.` to `z.`: `z.isodate()` and `z.image()`
    // do not exist, so the config threw on load, and the report said nothing.
    expect(result.config).toContain(
      'const timestamps = z.object({ published: z.coerce.date(), modified: z.coerce.date().nullish() })'
    )
    expect(result.config).toContain('const shots = z.array(z.string())')
    expect(note(result, 'timestamps (s.isodate)')?.kind).toBe('review')
    expect(note(result, 'shots (s.image)')?.kind).toBe('manual')
    expect(result.install).toContain('@contentmap/image')
  })

  it('replaces helpers in a schema it cannot take apart', () => {
    const other = migrate(
      `import { defineCollection, defineConfig, s } from 'velite'
const posts = defineCollection({
  name: 'Post', pattern: 'posts/*.md',
  schema: s.union([s.object({ kind: s.literal('a'), at: s.isodate() }), s.object({ kind: s.literal('b'), cover: s.image() })])
})
export default defineConfig({ collections: { posts } })
`,
      'velite'
    )
    expect(other.config).not.toMatch(/z\.(?:image|isodate)\(/)
    expect(other.config).toContain('at: z.coerce.date()')
    expect(other.config).toContain('cover: z.string()')
    expect(note(other, 'posts.schema (s.image)')?.kind).toBe('manual')
  })

  it('keeps the chain after a helper', () => {
    // `s.isodate().optional()` became `z.coerce.date()`: required, so every
    // post without the field failed validation.
    expect(field('updated')).toBe('z.coerce.date().nullish()')
    expect(field('cover')).toBe('z.string().optional()')
  })

  it('fills a raw field from the body, in transform', () => {
    // A `raw: z.string()` field is never handed the body — contentmap puts it
    // in `content` — so every document failed validation on it.
    expect(field('raw')).toBeUndefined()
    expect(result.config).toContain('transform: (doc, ctx) => ({')
    expect(result.config).toContain('raw: ctx.body')
    expect(result.config).not.toContain('content: z.string()')
  })

  it('keeps a unique field, and points at siblings() rather than a cycle', () => {
    expect(field('code')).toBe('z.string()')
    const hint = note(result, 'posts.code (s.unique)')?.hint ?? ''
    // The old hint said to read `ctx.documents(...)`, which for the
    // collection's own documents is a cycle the build aborts on.
    expect(hint).toContain('(await ctx.siblings()).some(other => other.code === doc.code)')
    expect(hint).not.toMatch(/that reads `ctx\.documents/)
  })
})

describe('content-collections spreads', () => {
  const result = fixture('content-collections-spreads')

  it('follows spreads in the collection list', () => {
    expect(result.collections).toEqual(['posts', 'pages'])
  })

  it('carries a shared schema and a helper, without importing zod twice', () => {
    expect(result.config).toContain('const base = z.object({ title: z.string() })')
    expect(result.config).toContain("import { wordCount } from './lib/words.mjs'")
    expect(result.config.match(/from 'zod'/g)).toHaveLength(1)
  })
})

describe('content-collections function schemas', () => {
  const result = fixture('content-collections-function-schema')

  it('turns `(z) => ({ … })` into the z.object it describes', () => {
    // Copied unchanged, the schema was a function: contentmap cannot validate
    // with one, the build failed, and the report said nothing needed attention.
    // With `content`, which content-collections before 0.12, the versions
    // that took a function, added to every frontmatter document unasked.
    // contentmap passes only what the schema declares, so `doc.content` was
    // undefined.
    expect(result.config).toContain(
      'schema: z.object({\n    content: z.string(),\n    title: z.string(),\n    tags: z.array(z.string()).optional()\n  })'
    )
    expect(note(result, 'posts.schema')?.message).toContain('with the `content` field')
  })

  it('lays out a config saved with CRLF as it does one saved with LF', () => {
    // Windows editors save CRLF. The layout looked for `{` then `\n`, found
    // `\r\n`, and put `content: z.string()` on the line with `{`.
    const path = join(FIXTURES, 'content-collections-function-schema', 'content-collections.ts')
    const crlf = migrate(
      readFileSync(path, 'utf8').replace(/\r?\n/g, '\r\n'),
      'content-collections',
      path
    )
    expect(crlf.config).toBe(result.config.replace(/\r?\n/g, '\r\n'))
    expect(crlf.config).not.toMatch(/[^\r]\n/)
  })

  it('renames the parameter when it is not called z', () => {
    expect(result.config).toContain(
      'schema: z.object({ content: z.string(), text: z.string().min(1) })'
    )
    expect(result.config).not.toContain('zod.')
  })

  it('calls a block body with zod rather than guessing at it', () => {
    expect(result.config).toMatch(
      /schema: z\.object\(\{ content: z\.string\(\), \.\.\.\(z => \{[\s\S]*return \{ heading \}\n {2}\}\)\(z\) \}\)/
    )
  })

  it('adds no `content` where the parser gives none, or the shape has one', () => {
    const lift = (props: string) =>
      migrate(
        `import { defineCollection, defineConfig } from '@content-collections/core'
const posts = defineCollection({ name: 'posts', directory: 'p', include: '*.yaml', ${props} })
export default defineConfig({ collections: [posts] })
`,
        'content-collections'
      ).config
    expect(lift("parser: 'yaml', schema: z => ({ title: z.string() })")).toContain(
      'schema: z.object({ title: z.string() })'
    )
    expect(lift('schema: z => ({ title: z.string(), content: z.string().min(1) })')).toContain(
      'schema: z.object({ title: z.string(), content: z.string().min(1) })'
    )
  })

  it('says so in the report', () => {
    for (const key of ['posts', 'notes', 'pages']) {
      expect(note(result, `${key}.schema`)?.message, key).toContain('z.object')
    }
  })
})

describe('content-collections transform context', () => {
  const result = fixture('content-collections-context')

  it('takes a destructured `_meta` from the context, not the document', () => {
    // contentmap's document is the schema's output, so `_meta` read as
    // undefined and `_meta.path` threw on the first build.
    expect(result.config).toContain(
      'transform: ({ ...author }, { meta: _meta }) => ({ ...author, id: _meta.path })'
    )
  })

  it('awaits documents(), which returns a promise here', () => {
    expect(result.config).toContain(
      'const author = (await context.documents(authors)).find(a => a.id === document.author)'
    )
    // Destructured, in a transform that was not async: it has to become one.
    expect(result.config).toContain('transform: async (note, { documents }) => ({')
    expect(result.config).toContain(
      'by: (await documents(authors)).find(a => a.id === note.author)?.name'
    )
  })

  it("hands cache()'s input to the function, which contentmap calls with nothing", () => {
    expect(result.config).toContain(
      'context.cache(document.content, () => (async content => content.split(/\\s+/).filter(Boolean).length)(document.content))'
    )
    expect(result.config).toContain('await cache(note.author, () => shout(note.author))')
    // Not as a default parameter: `(content = content) =>` reads itself, and
    // the build threw "Cannot access 'content' before initialization".
    expect(result.config).not.toContain('content = content')
    expect(result.config).toContain(
      'words: await cache(content, () => (async content => content.split(/\\s+/).filter(Boolean).length)(content))'
    )
  })

  it('reads a rewritten transform at its own offsets', () => {
    // Offsets from the transform as written were spliced into it after
    // documents() was awaited, which shifted everything: the destructured
    // context came out as `{ page, metauments }`, a method as `function ction`.
    expect(result.config).toContain('transform: async (page, { documents, meta }) => ({')
    expect(result.config).toContain('transform: async function (note, context) {')
    expect(result.config).not.toContain('metauments')
    expect(result.config).not.toContain('function ction')
  })

  it("moves only the document's own `_meta`, not another document's", () => {
    expect(result.config).toContain('path: meta.path,')
    expect(result.config).toContain('.find(a => a._meta.path === page.author)?.name')
  })

  const single = (transform: string) =>
    migrate(
      `import { defineCollection, defineConfig } from '@content-collections/core'
const authors = defineCollection({ name: 'authors', directory: 'a', include: '*.md', schema: z.object({}) })
const posts = defineCollection({
  name: 'posts', directory: 'p', include: '*.md', schema: z.object({}),
  transform: ${transform}
})
export default defineConfig({ collections: [authors, posts] })
`,
      'content-collections'
    )

  it('reads a destructured `_meta` off a context that has a name', () => {
    const result = single('({ _meta, ...doc }, context) => ({ ...doc, id: _meta.path, _meta })')
    expect(result.config).toContain(
      'transform: ({ ...doc }, context) => ({ ...doc, id: context.meta.path, _meta: context.meta })'
    )
  })

  it('says a transform declared elsewhere was not rewritten', () => {
    const result = single('withAuthor')
    const found = note(result, 'posts.transform')
    expect(found?.message).toContain(
      '`withAuthor` is declared outside the config and was carried over unchanged'
    )
    expect(found?.hint).toContain('Nothing inside that function was rewritten')
    expect(found?.hint).not.toContain('were rewritten for them')
  })

  it('says so when documents() is called where it cannot be awaited', () => {
    const result = single(
      '(doc, context) => ({ ...doc, all: [1].map(() => context.documents(authors)) })'
    )
    expect(result.config).toContain('[1].map(() => context.documents(authors))')
    expect(note(result, 'posts.transform')?.message).toContain('not async')
  })

  it('describes the context contentmap really passes', () => {
    const hint =
      result.notes.find(
        n => n.collection === 'posts' && n.message.includes('context object is not the same')
      )?.hint ?? ''
    expect(hint).not.toContain('`cache()` has no equivalent')
    expect(hint).toContain('`siblings()`')
    expect(hint).toContain('`cache()`')
  })
})

describe('completion callbacks', () => {
  it("turns contentlayer's onSuccess into afterBuild, handed the importData it expects", () => {
    const result = fixture('contentlayer-on-success')
    expect(result.config).toContain('afterBuild: async ctx => {')
    expect(result.config).toContain(
      "const importData = async () => ({ allPosts: ctx.documents('posts') })"
    )
    // The body is untouched, down to the destructuring.
    expect(result.config).toContain('const { allPosts } = await importData()')
    // The helper, and the fs imports the body uses, come along.
    expect(result.config).toContain('function countTags(posts) {')
    expect(result.config).toContain("import { mkdirSync, writeFileSync } from 'node:fs'")
    expect(note(result, 'onSuccess')?.message).toContain('afterBuild')
  })

  it("turns velite's complete into afterBuild, and reports prepare", () => {
    const result = fixture('velite-complete')
    expect(result.config).toContain("const data = { posts: ctx.documents('posts') }")
    expect(result.config).toContain("await mkdir('generated', { recursive: true })")
    // prepare changed output before it was written; there is no hook there.
    expect(note(result, 'prepare')?.kind).toBe('manual')
    expect(result.config).not.toContain('Injected')
  })

  it('turns each content-collections onSuccess into its own hook', () => {
    const result = fixture('content-collections-on-success')
    expect(result.config).toContain('afterBuild: [')
    expect(result.config).toContain("const docs = ctx.documents('posts')")
    expect(result.config).toContain("const docs = ctx.documents('pages')")
    expect(result.notes.some(n => n.kind === 'unsupported')).toBe(false)
  })
})

describe('every fixture', () => {
  it.each(readdirSync(FIXTURES))('%s parses, and imports nothing from the old tool', name => {
    const { config } = fixture(name)
    const parsed = ts.createSourceFile('out.ts', config, ts.ScriptTarget.Latest, true)
    const diagnostics = (parsed as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics
    expect(diagnostics ?? [], config).toHaveLength(0)
    expect(config).not.toMatch(
      /from '(?:contentlayer2?|next-contentlayer2?|velite|@content-collections\/[^']+)(?:\/[^']*)?'/
    )
  })
})
