import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { CompletionItem, TextEdit } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { describe, expect } from 'vitest'
import { createBuilder } from '../../contentmap/src/builder.ts'
import { CONFIG as config, fixtureTest } from '../../contentmap/test/helpers.ts'
import { Projects } from '../src/projects.ts'
import { Frontmatter, withoutSnippets } from '../src/service.ts'

const SCHEMA = `z.object({
  title: z.string().describe('The headline'),
  date: z.coerce.date(),
  kind: z.enum(['post', 'note']),
  draft: z.boolean().default(false),
  tags: z.array(z.enum(['news', 'howto'])).default([]),
  author: z.object({ name: z.string(), url: z.string().optional() }).optional(),
  content: z.string()
})`
const CONFIG = (options = '', collection = '', schema = SCHEMA) =>
  config(`
const posts = defineCollection({
  directory: 'content', include: '**/*.{md,mdx}', exclude: 'drafts/**', ${collection}
  schema: ${schema}
})
export default defineConfig({ ${options} collections: { posts } })`)

/** Build a project and return an editor for it. `|` in a text is the cursor. */
async function edit(
  dir: string,
  { source = CONFIG(), folders = [dir] }: { source?: string; folders?: string[] } = {}
) {
  await writeFile(join(dir, 'contentmap.config.ts'), source)
  await createBuilder({ root: dir }).build()
  const service = new Frontmatter(new Projects(folders))
  let version = 0
  const open = (text: string, file: string) => {
    const at = text.indexOf('|')
    const uri = pathToFileURL(join(dir, file)).href
    const document = TextDocument.create(uri, 'markdown', ++version, text.replace('|', ''))
    return { document, position: document.positionAt(at) }
  }
  const complete = async (text: string, file = 'content/a.md') => {
    const { document, position } = open(text, file)
    return await service.complete(document, position)
  }
  return {
    service,
    complete,
    labels: async (text: string, file?: string) => (await complete(text, file)).map(i => i.label),
    hover: async (text: string, file = 'content/a.md') => {
      const { document, position } = open(text, file)
      return await service.hover(document, position)
    },
    check: async (text: string, file = 'content/a.md') => {
      const { document } = open(text, file)
      const found = await service.check(document)
      return {
        found,
        fixes: service.fixes(document.uri, found),
        /** `line:from-to message`, which is what somebody sees underlined. */
        lines: found.map(
          ({ range: { start, end }, message }) =>
            `${start.line}:${start.character}-${end.character} ${message}`
        )
      }
    }
  }
}

const inserted = (items: CompletionItem[], label: string) => {
  const item = items.find(i => i.label === label)
  return item?.textEdit?.newText ?? item?.insertText
}

describe('completion', () => {
  fixtureTest('offers the fields a document does not have yet', async ({ fixture }) => {
    const { complete, labels } = await edit(fixture.dir)
    const found = await complete('---\ntitle: A\n|\n---\n# Hello\n')
    const names = found.map(i => i.label)
    expect(names).toEqual(expect.arrayContaining(['date', 'kind', 'draft', 'tags', 'author']))
    expect(names).not.toContain('title')
    // The body is written below, though the schema has it.
    expect(names).not.toContain('content')

    // The colon too, also for a date, which JSON Schema has no type for.
    expect(inserted(found, 'date')).toMatch(/^date: /)
    // An empty list is what leaving the field out means already.
    expect(inserted(found, 'tags')).toMatch(/^tags:\n {2}- /)

    expect(await labels('---\ntitle: A\nauthor:\n  |\n---\n')).toEqual(
      expect.arrayContaining(['name', 'url'])
    )
  })

  fixtureTest('offers the values a field accepts', async ({ fixture }) => {
    const { labels } = await edit(fixture.dir)
    expect(await labels('---\nkind: |\n---\n')).toEqual(['post', 'note'])
    expect(await labels('---\ntags:\n  - |\n---\n')).toEqual(['news', 'howto'])
    expect((await labels('---\ndraft: |\n---\n')).sort()).toEqual(['false', 'true'])
  })

  fixtureTest('replaces what is typed, wherever it stands', async ({ fixture }) => {
    const { complete, labels } = await edit(fixture.dir, {
      source: CONFIG('', '', SCHEMA.replace('kind:', "'due-date': z.string().optional(), kind:"))
    })
    const cases: [text: string, label: string, after: string][] = [
      // Above another field, which YAML reads as one name over two lines.
      ['---\ndue-|\ntitle: A\n---\n', 'due-date', '---\ndue-date: \ntitle: A\n---\n'],
      [
        '---\ntitle: A\nki|\ndraft: true\n---\n',
        'kind',
        '---\ntitle: A\nkind: \ndraft: true\n---\n'
      ],
      ['---\nauthor:\n  na|\n  url: x\n---\n', 'name', '---\nauthor:\n  name: \n  url: x\n---\n'],
      ['---\r\nki|\r\ntitle: A\r\n---\r\n', 'kind', '---\r\nkind: \r\ntitle: A\r\n---\r\n'],
      // Between the two quotes an editor types.
      ['---\nkind: "|"\n---\n', 'post', '---\nkind: post\n---\n'],
      ["---\nkind: '|'\n---\n", 'post', '---\nkind: post\n---\n'],
      // Another name for a field that has a value.
      ['---\nda|te: x\n---\n', 'kind', '---\nkind: x\n---\n']
    ]
    for (const [text, label, after] of cases) {
      const found = (await complete(text)).find(i => i.label === label)
      const document = TextDocument.create('file:///a.md', 'markdown', 1, text.replace('|', ''))
      expect(TextDocument.applyEdits(document, [found!.textEdit as TextEdit]), text).toBe(after)
    }
    // Fields that are there already, a comment, and text over several lines.
    expect(await labels('---\nki|\ntitle: A\n---\n')).not.toContain('title')
    expect(await labels('---\n# ki|\n---\n')).toEqual([])
    expect(await labels('---\ntitle: some\n  te|\n---\n')).toEqual([])
    expect(await labels('---\ntitle: >-\n  some\n  te|\n---\n')).toEqual([])
  })

  fixtureTest('works while the closing fence is still missing', async ({ fixture }) => {
    const { labels, check } = await edit(fixture.dir)
    expect(await labels('---\n|')).toContain('title')
    expect(await labels('---\ntitle: A\nkind: |\n\n# Hello\n')).toEqual(['post', 'note'])
    // Every field still to be typed would be reported missing.
    expect((await check('---\ntitle: A\n')).found).toEqual([])
  })

  fixtureTest('writes the whole block in a file that has none', async ({ fixture }) => {
    const { complete, labels } = await edit(fixture.dir)
    for (const typed of ['|', '--|', '---|', '---|\n\n# Hello\n']) {
      const [item, ...others] = await complete(typed)
      expect(others).toEqual([])
      expect(item?.textEdit?.newText).toBe('---\ntitle: $1\ndate: $2\nkind: $3\n---\n\n$0')
    }
    expect(await labels('# Hello|')).toEqual([])
    expect(await labels('\n|')).toEqual([])
    // It has some already.
    expect(await labels('---|\ntitle: A\n---\n')).toEqual([])
  })

  fixtureTest('writes no snippets for an editor that knows none', async ({ fixture }) => {
    const { complete } = await edit(fixture.dir)
    const items = await complete('---\n|\n---\n')
    expect(inserted(items, 'draft')).toBe('draft: ${1:false}')
    const plain = withoutSnippets(items)
    expect(inserted(plain, 'draft')).toBe('draft: false')
    expect(inserted(plain, 'Post')).toBe('title: \ndate: \nkind: ')
    expect(JSON.stringify(plain.map(i => [i.insertText, i.textEdit]))).not.toContain('$')
    expect(new Set(plain.map(i => i.insertTextFormat))).toEqual(new Set([1]))
  })

  fixtureTest('stays out of the body and of other files', async ({ fixture }) => {
    const { labels, hover, check } = await edit(fixture.dir)
    const text = '---\ntitle: A\n---\n\nti|\n\n---\n\nkind: x\n'
    expect(await labels(text)).toEqual([])
    expect(await hover(text)).toBeNull()

    // Excluded, hidden, of another type, outside the collection.
    for (const file of ['content/drafts/a.md', 'content/.a.md', 'content/a.txt', 'README.md']) {
      expect(await labels('---\n|\n---\n', file)).toEqual([])
      expect((await check('---\nx: 1\n---\n', file)).found).toEqual([])
    }
    expect(await labels('---\n|\n---\n', 'content/2026/deep/a.mdx')).toContain('title')
  })

  fixtureTest('reads files as editors on Windows save them', async ({ fixture }) => {
    const { labels, check } = await edit(fixture.dir)
    expect(await labels('---\r\ntitle: A\r\nkind: |\r\n---\r\n# Hi\r\n')).toEqual(['post', 'note'])
    expect(await labels('\ufeff---\nkind: |\n---\n')).toEqual(['post', 'note'])
    const { lines } = await check('---\r\ntitle: A\r\ndate: 2026-01-02\r\nkind: psot\r\n---\r\n')
    expect(lines).toEqual([expect.stringMatching(/^3:6-10 Value is not accepted/)])
  })
})

describe('hover', () => {
  fixtureTest('shows what the schema says of a field', async ({ fixture }) => {
    const { hover } = await edit(fixture.dir)
    const title = await hover('---\nti|tle: A\n---\n')
    expect(title?.contents).toMatchObject({ value: '#### Post\n\nThe headline' })
    expect(title?.range).toEqual({
      start: { line: 1, character: 0 },
      end: { line: 1, character: 5 }
    })
  })
})

describe('checks', () => {
  const VALID = 'title: A\ndate: 2026-01-02\nkind: post\n'

  fixtureTest('says nothing of a document the build accepts', async ({ fixture }) => {
    const { check } = await edit(fixture.dir)
    expect((await check(`---\n${VALID}tags: [news]\n---\n# Hi\n`)).found).toEqual([])
    expect((await check('# No frontmatter\n')).found).toEqual([])
  })

  fixtureTest('reports what the schema refuses, where it stands', async ({ fixture }) => {
    const { check } = await edit(fixture.dir)
    const { found, lines } = await check('---\ntitle: 12\nkind: psot\n---\n')
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^1:7-9 Incorrect type/),
        expect.stringMatching(/^2:6-10 Value is not accepted/),
        expect.stringMatching(/Missing property "date"/)
      ])
    )
    expect(new Set(found.map(d => `${d.severity} ${d.source}`))).toEqual(new Set(['1 contentmap']))
  })

  fixtureTest('misses the required fields of an empty block', async ({ fixture }) => {
    const { check } = await edit(fixture.dir)
    const { lines } = await check('---\n---\n')
    expect(lines).toHaveLength(3)
    for (const text of ['\n', '# title:\n', '\n  # title:\n\n']) {
      expect((await check(`---\n${text}---\n`)).lines).toEqual(lines)
    }
  })

  fixtureTest('reports only the syntax while YAML does not parse', async ({ fixture }) => {
    const { check } = await edit(fixture.dir)
    const { found } = await check('---\ntitle: [\n---\n')
    expect(found).toHaveLength(1)
    expect(found[0]!.message).toMatch(/Flow sequence/)
  })

  fixtureTest('does not mind an anchor that nothing refers to', async ({ fixture }) => {
    const { check } = await edit(fixture.dir)
    const text = `---\n${VALID}author: &me { name: A }\n---\n`
    expect((await check(text)).found).toEqual([])
    // It hid what the build does refuse.
    expect((await check(text.replace('post', 'psot'))).lines).toEqual([
      expect.stringMatching(/^3:6-10 Value is not accepted/)
    ])
    expect((await check(`---\n${VALID}author: *me\n---\n`)).lines).toEqual([
      expect.stringMatching(/^4:8-11 Unresolved alias/)
    ])
  })

  fixtureTest('keeps to the schema of the collection', async ({ fixture }) => {
    const { check, labels } = await edit(fixture.dir)
    const text = VALID.replace('post', 'psot')
    for (const to of ['https://example.com/s.json', './s.json', 'none']) {
      const comment = `# yaml-language-server: $schema=${to}\n`
      expect((await check(`---\n${comment}${text}---\n`)).lines).toEqual([
        expect.stringMatching(/^4:6-10 Value is not accepted/)
      ])
      expect(await labels(`---\n${comment}kind: |\n---\n`)).toEqual(['post', 'note'])
    }
    expect((await check(`---\n$schema: ./s.json\n${text}---\n`)).lines).toEqual([
      expect.stringMatching(/^4:6-10 Value is not accepted/),
      '1:0-7 "$schema" is not in the schema and is discarded.'
    ])
  })

  fixtureTest(
    'refuses a date where the schema wants text, as the build does',
    async ({ fixture }) => {
      const source = CONFIG(
        "onValidationError: 'warn',",
        '',
        `z.object({
        text: z.string().optional(), iso: z.iso.date().optional(), list: z.array(z.string()).optional(),
        date: z.coerce.date().optional(), either: z.union([z.string(), z.date()]).optional(),
        number: z.number().optional()
      })`
      )
      const refused = [
        'text: 2026-01-02',
        'text: 2026-1-2 10:00:00',
        'text: 2026-01-02T10:00:00.5+01:00 # when',
        'iso: 2026-01-02',
        'list: [a, 2026-01-02]',
        'list:\n  - 2026-01-02',
        'number: 2026-01-02'
      ]
      const accepted = [
        'text: "2026-01-02"',
        'text: 2026-01',
        'text: 2026-1-2',
        'text: 2026-01-02 is a day',
        'text: !!str 2026-01-02',
        'date: 2026-01-02',
        'either: 2026-01-02'
      ]
      const texts = [...refused, ...accepted].map(text => `---\n${text}\n---\n`)
      for (const [i, text] of texts.entries()) await fixture.write(`content/${i}.md`, text)
      const { check } = await edit(fixture.dir, { source })
      const { diagnostics } = await createBuilder({ root: fixture.dir }).build()
      const built = new Set(diagnostics.map(d => d.file))
      for (const [i, text] of texts.entries()) {
        const { found } = await check(text)
        expect({ text, marks: found.length }).toEqual({ text, marks: i < refused.length ? 1 : 0 })
        expect({ text, built: built.has(`${i}.md`) }).toEqual({ text, built: i < refused.length })
      }
      expect((await check('---\ntext: 2026-01-02\n---\n')).lines).toEqual([
        '1:6-16 YAML reads 2026-01-02 as a date, and the schema wants text. Put it in quotes.'
      ])
    }
  )

  fixtureTest(
    'accepts what the schema converts or replaces, as the build does',
    async ({ fixture }) => {
      const schema = `z.object({
        rating: z.coerce.number().min(1).optional(), code: z.coerce.string().optional(),
        pinned: z.coerce.boolean().optional(),
        list: z.preprocess(v => [v].flat(), z.array(z.string())).optional(),
        kind: z.enum(['post', 'note']).catch('post').describe('What it is'),
        size: z.preprocess(v => v ?? 'm', z.string()), order: z.number().catch(0).nullable()
      })`
      const source = CONFIG("onValidationError: 'warn',", '', schema)
      const accepted = [
        'rating: "5"',
        'code: 7',
        'code: 2026-01-02',
        'pinned: "yes"',
        'list: one',
        'kind: page',
        'kind: note'
      ]
      const texts = [...accepted, 'rating: 0'].map(text => `---\n${text}\n---\n`)
      for (const [i, text] of texts.entries()) await fixture.write(`content/${i}.md`, text)
      const { check, complete, labels, hover } = await edit(fixture.dir, { source })
      const { diagnostics } = await createBuilder({ root: fixture.dir }).build()
      const built = new Set(diagnostics.map(d => d.file))
      for (const [i, text] of texts.entries()) {
        const refused = i === accepted.length
        const { found } = await check(text)
        expect({ text, marks: found.length }).toEqual({ text, marks: refused ? 1 : 0 })
        expect({ text, built: built.has(`${i}.md`) }).toEqual({ text, built: refused })
      }
      // What they are for is still known.
      expect(await labels('---\nkind: |\n---\n')).toEqual(expect.arrayContaining(['post', 'note']))
      expect(await labels('---\npinned: |\n---\n')).toEqual(expect.arrayContaining(['true']))
      const fields = await complete('---\n|\n---\n')
      expect(fields.map(({ label }) => label)).toEqual(expect.arrayContaining(['kind', 'size']))
      expect(fields.find(({ label }) => label === 'kind')?.documentation).toBe('What it is')
      expect(JSON.stringify(await hover('---\nki|nd: post\n---\n'))).toContain('What it is')
    }
  )

  fixtureTest('says once and briefly that a text has the wrong form', async ({ fixture }) => {
    const schema = `z.object({
      url: z.url().optional(), email: z.email().optional(), day: z.iso.date().optional(),
      slug: z.string().regex(/^[a-z]+$/).optional()
    })`
    const { check } = await edit(fixture.dir, { source: CONFIG('', '', schema) })
    const right = 'url: https://example.com/a\nemail: a@example.com\nday: "2026-01-02"\nslug: a\n'
    expect((await check(`---\n${right}---\n`)).found).toEqual([])
    expect((await check('---\nurl: /about\nemail: a\nday: soon\nslug: A\n---\n')).lines).toEqual([
      '1:5-11 Not a valid uri.',
      '2:7-8 Not a valid email.',
      '3:5-9 Not a valid date.',
      '4:6-7 String does not match the pattern of "^[a-z]+$".'
    ])
  })

  fixtureTest('points at a field the build would drop, and fixes it', async ({ fixture }) => {
    const { check } = await edit(fixture.dir)
    const { found, lines, fixes } = await check(`---\n${VALID}tgas: [news]\nzebra: 1\n---\n`)
    expect(lines).toEqual([
      '4:0-4 "tgas" is not in the schema and is discarded. Did you mean "tags"?',
      '5:0-5 "zebra" is not in the schema and is discarded.'
    ])
    expect(found.map(d => d.severity)).toEqual([2, 2])
    expect(fixes).toHaveLength(1)
    expect(Object.values(fixes[0]!.edit!.changes!)[0]).toEqual([
      { range: found[0]!.range, newText: 'tags' }
    ])
  })

  fixtureTest('reads the text it is given, not one it had before', async ({ fixture }) => {
    const { service } = await edit(fixture.dir)
    const uri = pathToFileURL(join(fixture.dir, 'content/a.md')).href
    const messages = async (text: string, position?: { line: number; character: number }) => {
      // An editor counts from 1 again when a file is opened again.
      const document = TextDocument.create(uri, 'markdown', 1, text)
      if (position) await service.complete(document, position)
      return (await service.check(document)).map(d => d.message)
    }
    expect(await messages(`---\n${VALID.replace('post', 'psot')}---\n`)).toHaveLength(1)
    expect(await messages(`---\n${VALID}---\n`)).toEqual([])
    // Nor one that another server in the process had.
    for (const kind of ['post', 'psot']) {
      // No date in it, which would be asked about twice.
      const document = TextDocument.create(uri, 'markdown', 1, `---\nkind: ${kind}\n---\n`)
      const found = await new Frontmatter(new Projects([fixture.dir])).check(document)
      expect(found.filter(d => d.range.start.character === 6)).toHaveLength(kind === 'post' ? 0 : 1)
    }
    // Completing a word asks about the text without it, which is not the text.
    const half = `---\n${VALID}dra\n---\n`
    const typed = await messages(half)
    expect(typed).toHaveLength(1)
    expect(await messages(half, { line: 4, character: 3 })).toEqual(typed)
  })

  fixtureTest('is as strict as the config', async ({ fixture }) => {
    const text = '---\ntitle: A\ndate: 2026-01-02\nkind: psot\nzebra: 1\n---\n'
    const severities = async (source: string) => {
      const { found } = await (await edit(fixture.dir, { source })).check(text)
      return found.map(d => d.severity)
    }
    expect(await severities(CONFIG("onValidationError: 'warn', onUnknownField: 'fail',"))).toEqual([
      2, 1
    ])
    expect(
      await severities(CONFIG("onValidationError: 'ignore', onUnknownField: 'ignore',"))
    ).toEqual([])
    // A strict one refuses the document, which is said once.
    const strict = CONFIG('', '', SCHEMA.replace('z.object', 'z.strictObject'))
    const { found, fixes } = await (
      await edit(fixture.dir, { source: strict })
    ).check(`---\n${VALID}tgas: [news]\n---\n`)
    expect(found.map(d => `${d.severity} ${d.message as string}`)).toEqual([
      '1 "tgas" is not in the schema. Did you mean "tags"?'
    ])
    expect(fixes).toHaveLength(1)
    // A schema that keeps the fields it does not know loses none.
    const loose = SCHEMA.replace('z.object', 'z.looseObject')
    expect(await severities(CONFIG('', '', loose))).toEqual([1])
  })
})

describe('projects', () => {
  fixtureTest('knows the files a build reads, and no others', async ({ fixture }) => {
    const files = ['a.md', 'b.mdx', 'drafts/a.md', 'drafts/x/b.md', '.hidden/a.md', '.a.md']
    files.push('a(1).md', 'en/drafts/a.md', 'en/A.MD')
    for (const file of files) await fixture.write(`content/${file}`, '---\ntitle: A\n---\n')
    const cases: [include: string | string[], exclude?: string | string[]][] = [
      ['**/*.md'],
      ['**/*.{md,mdx}', 'drafts/**'],
      ['**/*.md', 'drafts'],
      ['**/*.md', 'drafts/'],
      ['**/*.md', './drafts/**'],
      ['**/*.md', '**/drafts/**'],
      ['**/*.md', ['drafts/*.md', 'a.md']],
      [['**/*.md', '!drafts/**']],
      [['**/*.md', '!drafts']],
      ['**/*.md', '!drafts/**'],
      ['./*.md'],
      ['drafts'],
      ['*.md'],
      ['!(a).md'],
      [['.hidden/*.md', '**/.a.md']],
      ['a\\(1\\).md'],
      ['en/*.MD']
    ]
    for (const [include, exclude] of cases) {
      const source = config(`export default defineConfig({ collections: { posts: defineCollection({
        directory: 'content', include: ${JSON.stringify(include)},
        ${exclude === undefined ? '' : `exclude: ${JSON.stringify(exclude)},`}
        schema: z.object({ title: z.string() })
      }) } })`)
      await fixture.write('contentmap.config.ts', source)
      const builder = createBuilder({ root: fixture.dir })
      await builder.build()
      const built = builder.documentsOf('posts').map(d => (d as any)._meta.filePath as string)
      // A pattern that finds nothing would compare nothing.
      expect(built, `${include}`).not.toEqual([])
      const projects = new Projects([fixture.dir])
      const known: string[] = []
      for (const file of files) {
        const path = join(fixture.dir, 'content', file)
        if ((await projects.match(path)).length > 0) known.push(file)
      }
      expect({ include, exclude, files: known.sort() }).toEqual({
        include,
        exclude,
        files: built.sort()
      })
    }
  })

  fixtureTest('uses a new schema as soon as a build wrote it', async ({ fixture }) => {
    const { labels } = await edit(fixture.dir)
    expect(await labels('---\n|\n---\n')).not.toContain('subtitle')
    const source = CONFIG().replace('title:', 'subtitle: z.string(), title:')
    await fixture.write('contentmap.config.ts', source)
    await createBuilder({ root: fixture.dir }).build()
    expect(await labels('---\n|\n---\n')).toContain('subtitle')

    // And a change of which files it is for.
    await fixture.write('contentmap.config.ts', source.replace("'**/*.{md,mdx}'", "'**/*.mdx'"))
    await createBuilder({ root: fixture.dir }).build()
    expect(await labels('---\n|\n---\n', 'content/a.md')).toEqual([])
    expect(await labels('---\n|\n---\n', 'content/a.mdx')).toContain('subtitle')
  })

  fixtureTest('finds an output directory of another name', async ({ fixture }) => {
    const source = CONFIG("output: { dir: 'src/generated/content' },")
    expect(await (await edit(fixture.dir, { source })).labels('---\n|\n---\n')).toContain('title')
  })

  fixtureTest('finds the app of content beside it', async ({ fixture }) => {
    const app = join(fixture.dir, 'apps/web')
    await mkdir(app, { recursive: true })
    const source = CONFIG().replace("directory: 'content'", "directory: '../../content'")
    const { labels } = await edit(app, { source, folders: [fixture.dir] })
    expect(await labels('---\n|\n---\n', '../../content/a.md')).toContain('title')
  })

  fixtureTest('knows a project built after the editor opened', async ({ fixture }) => {
    const projects = new Projects([fixture.dir])
    const path = join(fixture.dir, 'content/a.md')
    expect(await projects.match(path)).toEqual([])
    await fixture.write('contentmap.config.ts', CONFIG())
    await createBuilder({ root: fixture.dir }).build()
    expect((await projects.match(path)).map(m => m.collection)).toEqual(['posts'])
  })

  fixtureTest('offers nothing without a schema, and does not fail', async ({ fixture }) => {
    const source = CONFIG('output: { jsonSchema: false },')
    const editor = await edit(fixture.dir, { source })
    expect(await editor.labels('---\n|\n---\n')).toEqual([])
    expect((await editor.check('---\nzebra: 1\n---\n')).found).toEqual([])

    // The map names a schema that somebody deleted.
    const again = await edit(fixture.dir)
    await rm(join(fixture.dir, '.contentmap/json-schema/posts.json'))
    expect(await again.labels('---\n|\n---\n')).toEqual([])
    expect((await again.check('---\nzebra: 1\n---\n')).found).toEqual([])
  })

  fixtureTest('ignores a map it cannot read', async ({ fixture }) => {
    const map = join(fixture.dir, '.contentmap/json-schema/schema-map.json')
    await mkdir(dirname(map), { recursive: true })
    for (const text of ['{', '{}', 'null', '{"version":2,"collections":"new"}']) {
      await writeFile(map, text)
      const projects = new Projects([fixture.dir])
      expect(await projects.match(join(fixture.dir, 'content/a.md'))).toEqual([])
    }
  })

  fixtureTest('leaves a collection without frontmatter alone', async ({ fixture }) => {
    const source = CONFIG('', "parser: 'raw',")
    expect(await (await edit(fixture.dir, { source })).labels('---\n|\n---\n')).toEqual([])
  })
})
