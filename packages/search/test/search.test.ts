import { describe, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBuilder } from '../../contentmap/src/builder.ts'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'

const CORE = pathToFileURL(resolve(import.meta.dirname, '../../contentmap/src/index.ts')).href
const SEARCH = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

/** A phrase that only appears in the body, so finding it means the prose shipped. */
const PROSE = 'the pelican wheeled above the estuary at dusk'

const config = (
  hook: string
): string => `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { miniSearch, orama, pagefind } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), content: z.string() }),
  transform: doc => ({ ...doc, excerpt: doc.content.slice(0, 20) })
})
export default defineConfig({ collections: { posts }, afterBuild: ${hook} })
`

async function seed(fixture: Fixture, hook: string): Promise<void> {
  await fixture.write('contentmap.config.ts', config(hook))
  await fixture.write('content/a.md', `---\ntitle: Estuary\n---\n${PROSE}`)
  await fixture.write('content/b.md', '---\ntitle: Mountain\n---\nsnow lay on the high ridge')
}

describe('minisearch', () => {
  fixtureTest('builds an index a client can restore and search', async ({ fixture }) => {
    await seed(
      fixture,
      `miniSearch({ collections: [posts], fields: ['title', 'content'], store: ['title'], out: 'public/search.json' })`
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])

    const raw = await readFile(join(fixture.dir, 'public/search.json'), 'utf8')
    const { options, index } = JSON.parse(raw) as { options: object; index: object }

    // The options travel with the index precisely so this cannot drift.
    const { default: MiniSearch } = await import('minisearch')
    const restored = MiniSearch.loadJSON(JSON.stringify(index), options as never)
    const hits = restored.search('pelican') as { id: string; title?: string }[]

    expect(hits.length).toBe(1)
    expect(hits[0]!.id).toBe('posts/a')
    expect(hits[0]!.title).toBe('Estuary')
  })

  fixtureTest('indexes the body without shipping it', async ({ fixture }) => {
    // The whole point. `content` is searchable — the term hits — but the prose
    // itself is never in the payload, because it was indexed and not stored.
    await seed(
      fixture,
      `miniSearch({ collections: [posts], fields: ['title', 'content'], store: ['title'], out: 'public/search.json' })`
    )
    await createBuilder({ root: fixture.dir }).build()
    const raw = await readFile(join(fixture.dir, 'public/search.json'), 'utf8')

    expect(raw).not.toContain(PROSE)
    expect(raw).not.toContain('wheeled above')
    expect(raw).toContain('Estuary')
  })

  fixtureTest('warns about a field no document has', async ({ fixture }) => {
    await seed(
      fixture,
      `miniSearch({ collections: [posts], fields: ['titel', 'content'], store: ['title', 'id'], out: 'public/search.json' })`
    )
    const logs: string[] = []
    const builder = createBuilder({ root: fixture.dir })
    builder.on(event => {
      if (event.type === 'log' && event.level === 'warn') logs.push(event.message)
    })
    await builder.build()
    expect(logs.filter(log => log.includes('no document has'))).toEqual([
      expect.stringContaining('`titel`')
    ])
  })

  fixtureTest('warns when asked to store the corpus', async ({ fixture }) => {
    await seed(
      fixture,
      `miniSearch({ collections: [posts], fields: ['title'], store: ['title', 'content'], out: 'public/search.json' })`
    )
    const logs: string[] = []
    const builder = createBuilder({ root: fixture.dir })
    builder.on(event => {
      if (event.type === 'log' && event.level === 'warn') logs.push(event.message)
    })
    await builder.build()

    expect(logs.join('\n')).toContain('full text of every document')
    // ...and it is a warning, not a refusal: the file is still written.
    const raw = await readFile(join(fixture.dir, 'public/search.json'), 'utf8')
    expect(raw).toContain(PROSE)
  })

  /** Build with a hook, then restore the shipped index the way a client does. */
  const shipped = async (fixture: Fixture, extra: string) => {
    await seed(
      fixture,
      `miniSearch({ collections: [posts], fields: ['title', 'content'], store: ['title'], out: 'public/search.json', ${extra} })`
    )
    const warnings: string[] = []
    const builder = createBuilder({ root: fixture.dir })
    builder.on(event => {
      if (event.type === 'log' && event.level === 'warn') warnings.push(event.message)
    })
    const result = await builder.build()
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])
    const { options, index } = JSON.parse(await fixture.read('public/search.json'))
    const { default: MiniSearch } = await import('minisearch')
    return {
      options,
      search: MiniSearch.loadJSON(JSON.stringify(index), options),
      warnings: warnings.join('\n')
    }
  }

  fixtureTest('searchOptions are the search options a client gets', async ({ fixture }) => {
    // They were spread into the constructor options, where `prefix` means
    // nothing, so a prefix query found nothing unless nested one level down.
    const { search, warnings } = await shipped(fixture, 'searchOptions: { prefix: true }')
    expect(search.search('pelic').map(hit => hit.id)).toEqual(['posts/a'])
    expect(warnings).toBe('')
  })

  fixtureTest('constructor options go in options', async ({ fixture }) => {
    const { options } = await shipped(fixture, 'options: { autoSuggestOptions: { prefix: true } }')
    expect(options.autoSuggestOptions).toEqual({ prefix: true })
  })

  fixtureTest(
    'still reads constructor options from searchOptions, and says to move them',
    async ({ fixture }) => {
      // The workaround the misnamed option forced: nesting the real ones.
      const { search, warnings } = await shipped(
        fixture,
        'searchOptions: { searchOptions: { prefix: true } }'
      )
      expect(search.search('pelic').map(hit => hit.id)).toEqual(['posts/a'])
      expect(warnings).toContain('`options`')
    }
  )

  fixtureTest(
    'still indexes with a tokenize or processTerm given in searchOptions',
    async ({ fixture }) => {
      // 1.2.1 handed searchOptions to the constructor, so a processTerm there
      // decided what was indexed. Read as a search option only, it did
      // nothing: nothing searches at build time, and a function does not
      // ship. The stop word this one drops was indexed again.
      const { search, warnings } = await shipped(
        fixture,
        "searchOptions: { prefix: true, processTerm: t => (t === 'the' ? null : t.toLowerCase()) }"
      )
      expect(search.search('the')).toEqual([])
      expect(search.search('pelic').map(hit => hit.id)).toEqual(['posts/a'])
      expect(warnings).toContain('processTerm')
      expect(warnings).toContain('`options`')
    }
  )

  fixtureTest('says which options JSON cannot carry to the client', async ({ fixture }) => {
    // A function does not survive JSON.stringify. The index was built with a
    // processTerm the client never receives, and nothing said so.
    const { options, warnings } = await shipped(
      fixture,
      'options: { processTerm: t => t.toLowerCase() }, searchOptions: { boostDocument: () => 1 }'
    )
    expect(options).not.toHaveProperty('processTerm')
    expect(warnings).toContain('processTerm')
    expect(warnings).toContain('searchOptions.boostDocument')
    expect(warnings).toContain('loadJSON')
  })

  fixtureTest('indexes a date the same on every machine', async ({ fixture }) => {
    // MiniSearch turned a Date into text with toString(), which is the local
    // time: `2026-01-01` was indexed as 31 December 2025 in New York, and
    // under "Standard" and "Time" everywhere.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { miniSearch } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), date: z.coerce.date(), seen: z.array(z.coerce.date()) })
})
export default defineConfig({
  collections: { posts },
  afterBuild: miniSearch({ collections: [posts], fields: ['title', 'date', 'seen'], store: ['date'], out: 'public/search.json' })
})
`
    )
    await fixture.write(
      'content/a.md',
      '---\ntitle: Estuary\ndate: 2026-01-01\nseen: [2024-03-01]\n---\n'
    )

    const zone = process.env.TZ
    const written: string[] = []
    try {
      for (const TZ of ['America/New_York', 'Asia/Tokyo']) {
        process.env.TZ = TZ
        const result = await createBuilder({ root: fixture.dir }).build()
        expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])
        written.push(await fixture.read('public/search.json'))
      }
    } finally {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
    expect(written[0]).toBe(written[1])

    const { options, index } = JSON.parse(written[0]!)
    const { default: MiniSearch } = await import('minisearch')
    const search = MiniSearch.loadJSON(JSON.stringify(index), options)
    expect(search.search('2026').map(hit => hit.id)).toEqual(['posts/a'])
    expect(search.search('jan').map(hit => hit.id)).toEqual(['posts/a'])
    expect(search.search('mar 2024', { combineWith: 'AND' }).map(hit => hit.id)).toEqual([
      'posts/a'
    ])
    expect(search.search('2025')).toEqual([])
    expect(search.search('time')).toEqual([])
    // What a hit carries is the ISO form, as it was.
    expect(search.search('estuary')[0]!['date']).toBe('2026-01-01T00:00:00.000Z')
  })
})

describe('a field that holds an object', () => {
  // MiniSearch made text of one with toString(), so "object" found every
  // document that had an author. Pagefind has no place for one and left it
  // out, saying nothing.
  const seedAuthors = async (fixture: Fixture, hook: string): Promise<string[]> => {
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { miniSearch, pagefind } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const author = z.object({ name: z.string() })
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), author, links: z.array(author) })
})
export default defineConfig({ collections: { posts }, afterBuild: ${hook} })
`
    )
    await fixture.write(
      'content/a.md',
      '---\ntitle: Estuary\nauthor: { name: Rachel }\nlinks: [{ name: Tides }]\n---\n'
    )
    const warnings: string[] = []
    const builder = createBuilder({ root: fixture.dir })
    builder.on(event => {
      if (event.type === 'log' && event.level === 'warn') warnings.push(event.message)
    })
    const result = await builder.build()
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])
    return warnings
  }

  fixtureTest('is not indexed as "[object Object]" by minisearch', async ({ fixture }) => {
    const warnings = await seedAuthors(
      fixture,
      "miniSearch({ collections: [posts], fields: ['title', 'author', 'links', 'author.name'], store: ['author'], out: 'search.json' })"
    )
    const { options, index } = JSON.parse(await fixture.read('search.json'))
    const { default: MiniSearch } = await import('minisearch')
    const search = MiniSearch.loadJSON(JSON.stringify(index), options)
    expect(search.search('object')).toEqual([])
    // Stored, an object is what a hit carries, and a part of one is text.
    expect(search.search('rachel')[0]!['author']).toEqual({ name: 'Rachel' })
    expect(warnings).toEqual([
      expect.stringMatching(/^minisearch: `author` holds an object/),
      expect.stringMatching(/^minisearch: `links` holds an object/)
    ])
  })

  fixtureTest('is named when pagefind leaves it out', async ({ fixture }) => {
    const warnings = await seedAuthors(
      fixture,
      "pagefind({ collections: [posts], fields: ['title', 'links'], store: ['author'], filters: ['author', 'author.name'], out: 'pagefind' })"
    )
    expect(warnings).toEqual([
      expect.stringMatching(/^pagefind: `links` holds an object/),
      expect.stringMatching(/^pagefind: `author` holds an object/)
    ])
  })
})

describe('a document field named id or collection', () => {
  // The hook's own `id` is `<collection>/<_meta.id>`, unique across
  // collections. A frontmatter `id: 1` in two collections, spread over it,
  // gave two documents the same id and MiniSearch refused the whole index.
  const twoCollections = async (fixture: Fixture, hook: string): Promise<void> => {
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { miniSearch, orama } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const schema = z.object({ id: z.number(), title: z.string(), content: z.string() })
const posts = defineCollection({ directory: 'content/posts', include: '**/*.md', schema })
const notes = defineCollection({ directory: 'content/notes', include: '**/*.md', schema })
export default defineConfig({ collections: { posts, notes }, afterBuild: ${hook} })
`
    )
    await fixture.write('content/posts/a.md', '---\nid: 1\ntitle: Post one\n---\nalpha')
    await fixture.write('content/notes/a.md', '---\nid: 1\ntitle: Note one\n---\nbeta')
  }

  const build = async (fixture: Fixture) => {
    const warnings: string[] = []
    const builder = createBuilder({ root: fixture.dir })
    builder.on(event => {
      if (event.type === 'log' && event.level === 'warn') warnings.push(event.message)
    })
    const result = await builder.build()
    return { result, warnings: warnings.join('\n') }
  }

  fixtureTest('cannot override the id minisearch indexes by', async ({ fixture }) => {
    await twoCollections(
      fixture,
      `miniSearch({ collections: [posts, notes], fields: ['title', 'content'], store: ['title', 'id'], out: 'public/ms.json' })`
    )
    const { result, warnings } = await build(fixture)
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])
    // Said, rather than the field silently going missing from every hit.
    expect(warnings).toContain('`id`')

    const { options, index } = JSON.parse(await fixture.read('public/ms.json'))
    const { default: MiniSearch } = await import('minisearch')
    const search = MiniSearch.loadJSON(JSON.stringify(index), options)
    const ids = [...search.search('alpha'), ...search.search('beta')].map(hit => hit.id)
    expect(ids.sort()).toEqual(['notes/a', 'posts/a'])
  })

  fixtureTest('cannot override the id orama indexes by', async ({ fixture }) => {
    await twoCollections(
      fixture,
      `orama({ collections: [posts, notes], fields: ['title', 'content'], store: ['title', 'id', 'collection'], out: 'public/orama.json' })`
    )
    const { result, warnings } = await build(fixture)
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])
    expect(warnings).toContain('`id`')
    expect(warnings).toContain('`collection`')

    const { restore } = await import('@orama/plugin-data-persistence')
    const { search } = await import('@orama/orama')
    const db = await restore('json', await fixture.read('public/orama.json'))
    const found = await search(db, { term: 'alpha' })
    expect(
      found.hits.map(hit => [hit.id, (hit.document as { collection: string }).collection])
    ).toEqual([['posts/a', 'posts']])
  })
})

describe('orama', () => {
  fixtureTest('builds an index a client can restore and search', async ({ fixture }) => {
    await seed(
      fixture,
      `orama({ collections: [posts], fields: ['title', 'content'], store: ['title'], out: 'public/orama.json' })`
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])

    const raw = await readFile(join(fixture.dir, 'public/orama.json'), 'utf8')
    const { restore } = await import('@orama/plugin-data-persistence')
    const { search } = await import('@orama/orama')
    const db = await restore('json', raw)
    const found = await search(db, { term: 'pelican' })

    expect(found.hits.length).toBe(1)
    expect((found.hits[0]!.document as { title: string }).title).toBe('Estuary')
  })

  fixtureTest('indexes the body without shipping it', async ({ fixture }) => {
    // Orama stores every document it is given and keeps a sort copy of every
    // string, so a field that was only meant to be searchable shipped whole —
    // the corpus, with no warning, under the README's "indexed is not stored".
    await seed(
      fixture,
      `orama({ collections: [posts], fields: ['title', 'content'], store: ['title'], out: 'public/orama.json' })`
    )
    await createBuilder({ root: fixture.dir }).build()
    const raw = await fixture.read('public/orama.json')

    expect(raw).not.toContain(PROSE)
    expect(raw).not.toContain('wheeled above')

    // Still searchable, and a hit still renders from what was stored.
    const { restore } = await import('@orama/plugin-data-persistence')
    const { search } = await import('@orama/orama')
    const db = await restore('json', raw)
    const found = await search(db, { term: 'pelican' })
    expect(found.hits.map(hit => hit.document)).toEqual([
      { id: 'posts/a', collection: 'posts', title: 'Estuary' }
    ])
  })

  fixtureTest('searches the fields asked for, not the id and collection', async ({ fixture }) => {
    // The hook declares both so they can be filtered on, and Orama searches
    // everything declared as text. Every id starts with the collection's
    // name, so a visitor typing "posts" was given every post there is.
    await seed(
      fixture,
      `orama({ collections: [posts], fields: ['title', 'content'], store: ['title'], out: 'public/orama.json' })`
    )
    await fixture.write('content/c.md', '---\ntitle: Fences\n---\nhow to set the posts')
    await createBuilder({ root: fixture.dir }).build()

    const { restore } = await import('@orama/plugin-data-persistence')
    const { search } = await import('@orama/orama')
    const db = await restore('json', await fixture.read('public/orama.json'))
    const ids = async (query: object) =>
      (await search(db, query as never)).hits.map(hit => hit.id).sort()

    expect(await ids({ term: 'posts' })).toEqual(['posts/c'])
    // Still there to filter, group and count by.
    expect(await ids({ term: 'pelican', where: { collection: 'posts' } })).toEqual(['posts/a'])
    expect(await ids({ term: 'pelican', where: { collection: 'notes' } })).toEqual([])
    const { facets } = await search(db, { term: '', facets: { collection: {} } } as never)
    expect(facets?.['collection']?.values).toEqual({ posts: 3 })
  })

  fixtureTest('does not search a field that is only stored', async ({ fixture }) => {
    // Every stored field is declared, so that it can be filtered and sorted
    // by, and Orama searched it as well: "content" or "png" found every post
    // through the path or the cover a hit carries.
    await seed(
      fixture,
      `orama({ collections: [posts], fields: ['title'], store: ['title', 'excerpt', '_meta.path'], out: 'public/orama.json' })`
    )
    await createBuilder({ root: fixture.dir }).build()

    const { restore } = await import('@orama/plugin-data-persistence')
    const { search } = await import('@orama/orama')
    const db = await restore('json', await fixture.read('public/orama.json'))
    const ids = async (query: object) =>
      (await search(db, query as never)).hits.map(hit => hit.id).sort()

    expect(await ids({ term: 'snow' })).toEqual([])
    expect(await ids({ term: 'mountain' })).toEqual(['posts/b'])
    expect(await ids({ term: '', sortBy: { property: '_meta.path', order: 'DESC' } })).toHaveLength(
      2
    )
    expect(await ids({ term: '', where: { '_meta.path': 'b' } })).toEqual(['posts/b'])
  })

  fixtureTest('searches content that is not in English', async ({ fixture }) => {
    // Orama splits words by language. As English, a Russian page has no
    // words at all, so nothing in it could be found.
    const build = async (options: string) => {
      await seed(
        fixture,
        `orama({ collections: [posts], fields: ['title', 'content'], store: ['title'], ${options} out: 'public/orama.json' })`
      )
      await fixture.write('content/ru.md', '---\ntitle: Привет\n---\nБыстрая лиса прыгает')
      const result = await createBuilder({ root: fixture.dir }).build()
      expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])
      const { restore } = await import('@orama/plugin-data-persistence')
      const { search } = await import('@orama/orama')
      const db = await restore('json', await fixture.read('public/orama.json'))
      return (await search(db, { term: 'лиса' } as never)).hits.map(hit => hit.id)
    }
    expect(await build('')).toEqual([])
    expect(await build("language: 'russian',")).toEqual(['posts/ru'])
  })

  fixtureTest('searches a dotted field', async ({ fixture }) => {
    // Orama reads `author.name` as a path into the document. The hook hands
    // it a flat record with a key of that name, so it found nothing there and
    // indexed nothing, without a word: no error, and no hits either.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { orama } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), author: z.object({ name: z.string(), born: z.number() }), content: z.string() })
})
export default defineConfig({
  collections: { posts },
  afterBuild: orama({ collections: [posts], fields: ['title', 'author.name', 'author.born', '_meta.path'], store: ['title', '_meta.path'], out: 'public/orama.json' })
})
`
    )
    await fixture.write(
      'content/birds/a.md',
      `---\ntitle: Estuary\nauthor: { name: Rachel, born: 1907 }\n---\n${PROSE}`
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])

    const { restore } = await import('@orama/plugin-data-persistence')
    const { search } = await import('@orama/orama')
    const db = await restore('json', await fixture.read('public/orama.json'))
    const found = async (query: object) =>
      (await search(db, query as never)).hits.map(hit => hit.document)
    const hit = {
      id: 'posts/birds/a',
      collection: 'posts',
      title: 'Estuary',
      '_meta.path': 'birds/a'
    }

    expect(await found({ term: 'rachel' })).toEqual([hit])
    expect(await found({ term: 'birds', properties: ['_meta.path'] })).toEqual([hit])
    expect(await found({ term: '', where: { 'author.born': { lt: 1950 } } })).toEqual([hit])
    expect(await found({ term: '', sortBy: { property: '_meta.path', order: 'ASC' } })).toEqual([
      hit
    ])
  })

  fixtureTest('types fields from their values, not all as strings', async ({ fixture }) => {
    // Every field was declared `'string'`, and Orama refuses a document whose
    // value does not match: a date, a tag list or a number failed the build.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { orama } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), date: z.coerce.date(), tags: z.array(z.string()), rank: z.number(), draft: z.boolean(), series: z.string().nullable(), content: z.string() })
})
export default defineConfig({
  collections: { posts },
  afterBuild: orama({ collections: [posts], fields: ['title', 'tags'], store: ['title', 'date', 'rank', 'draft', 'series'], out: 'public/orama.json' })
})
`
    )
    await fixture.write(
      'content/a.md',
      `---\ntitle: Estuary\ndate: 2026-01-02\ntags: [birds, coast]\nrank: 3\ndraft: false\nseries: null\n---\n${PROSE}`
    )

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])

    const { restore } = await import('@orama/plugin-data-persistence')
    const { search } = await import('@orama/orama')
    const db = await restore('json', await fixture.read('public/orama.json'))
    // A tag is searchable, and a number can be filtered on as one.
    const found = await search(db, { term: 'coast', where: { rank: { gte: 3 } } })
    expect(found.hits.map(hit => hit.document)).toEqual([
      expect.objectContaining({
        title: 'Estuary',
        date: '2026-01-02T00:00:00.000Z',
        rank: 3,
        draft: false
      })
    ])
  })

  fixtureTest('takes a field whose values are not all of one type', async ({ fixture }) => {
    // YAML reads `version: 2` as a number and `version: 2.1.0` as text. The
    // first value decided the type of the field, and Orama refused the first
    // document with another: the build failed, naming no document, and
    // `schema: { version: 'string' }` did not help.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { orama } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const schema = z.looseObject({ title: z.string() })
const notes = defineCollection({ directory: 'content/notes', include: '*.md', schema })
const posts = defineCollection({ directory: 'content/posts', include: '*.md', schema })
const collections = { notes, posts }
export default defineConfig({
  collections,
  afterBuild: orama({ collections: [notes, posts], fields: ['title', 'version', 'tags', 'rank', 'author'], store: ['version', 'tags', 'order'], schema: { rank: 'string' }, out: 'public/orama.json' })
})
`
    )
    await fixture.write(
      'content/notes/a.md',
      '---\ntitle: One\nversion: 2\ntags: [2024, null]\nrank: 7\norder: 1\nauthor: Ann\n---\n'
    )
    await fixture.write(
      'content/posts/b.md',
      '---\ntitle: Two\nversion: 2.1.0\ntags: coast\nrank: high\norder: first\nauthor: { name: Bo }\n---\n'
    )
    const warnings: string[] = []
    const builder = createBuilder({ root: fixture.dir })
    builder.on(event => {
      if (event.type === 'log' && event.level === 'warn') warnings.push(event.message)
    })
    const result = await builder.build()
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])
    // One of its values has no text to search, so the field is left out.
    expect(warnings).toEqual([expect.stringContaining('`author`')])

    const { restore } = await import('@orama/plugin-data-persistence')
    const { search } = await import('@orama/orama')
    const db = await restore('json', await fixture.read('public/orama.json'))
    const found = async (term: string) =>
      (await search(db, { term } as never)).hits.map(hit => hit.document)
    // Searched as text, and handed back as it was written.
    const a = { id: 'notes/a', collection: 'notes', version: 2, tags: [2024, null], order: 1 }
    const b = {
      id: 'posts/b',
      collection: 'posts',
      version: '2.1.0',
      tags: 'coast',
      order: 'first'
    }
    expect(await found('2024')).toEqual([a])
    expect(await found('7')).toEqual([a])
    expect(await found('coast')).toEqual([b])
    expect(await found('high')).toEqual([b])
  })
})

describe('pagefind', () => {
  fixtureTest('writes a bundle through ctx.writeFile, not around it', async ({ fixture }) => {
    // Pagefind's own writeFiles() would put the bundle on disk itself, which
    // skips the byte-compare, the atomic write, and — the one that bites — the
    // watcher exemption, so a dev build would rebuild on its own output.
    await seed(
      fixture,
      `pagefind({ collections: [posts], fields: ['title', 'content'], store: ['title'], out: 'public/pagefind' })`
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])

    const { readdir } = await import('node:fs/promises')
    const written = await readdir(join(fixture.dir, 'public/pagefind'))
    // The entry point a browser loads, plus the chunked index beside it.
    expect(written.some(name => name === 'pagefind.js')).toBe(true)
    expect(written.length).toBeGreaterThan(1)
  })

  /** Every record in a bundle: Pagefind's fragments are gzipped JSON. */
  const fragments = async (dir: string) => {
    const { readdir } = await import('node:fs/promises')
    const { gunzipSync } = await import('node:zlib')
    const names = await readdir(join(dir, 'fragment'))
    const out: { url: string; meta: Record<string, string>; filters: Record<string, string[]> }[] =
      []
    for (const name of names) {
      const raw = gunzipSync(await readFile(join(dir, 'fragment', name))).toString('utf8')
      out.push(JSON.parse(raw.replace(/^pagefind_dcd/, '')))
    }
    return out.sort((a, b) => a.url.localeCompare(b.url))
  }

  const tagged = async (fixture: Fixture, options: string): Promise<void> => {
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { pagefind } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content/posts', include: '**/*.md',
  schema: z.object({ title: z.string(), tags: z.array(z.string()), content: z.string() })
})
export default defineConfig({
  collections: { posts },
  afterBuild: pagefind({ collections: [posts], fields: ['title', 'content'], store: ['title'], out: 'public/pagefind', ${options} })
})
`
    )
    await fixture.write(
      'content/posts/a.md',
      `---\ntitle: Estuary\ntags: [birds, coast]\n---\n${PROSE}`
    )
  }

  fixtureTest('hands url the whole document, not the projected row', async ({ fixture }) => {
    // `url` is typed as taking the document, and `_meta` is not one of the
    // indexed fields, so `doc._meta.path` threw on the projection.
    await tagged(fixture, 'url: doc => `/blog/${doc._meta.path}`')
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])

    const [record] = await fragments(join(fixture.dir, 'public/pagefind'))
    expect(record?.url).toBe('/blog/a')
  })

  fixtureTest('reads filters from the document, as the README shows them', async ({ fixture }) => {
    // `filters: ['tags']` read the projection too, where `tags` only existed
    // if it was also searchable or stored; the README's example wrote none.
    await tagged(fixture, "filters: ['tags']")
    await createBuilder({ root: fixture.dir }).build()

    const [record] = await fragments(join(fixture.dir, 'public/pagefind'))
    expect(record?.filters).toEqual({ tags: ['birds', 'coast'] })
    // ...and a filter is not thereby stored.
    expect(record?.meta).not.toHaveProperty('tags')
  })

  fixtureTest('points a hit at /<_meta.path> by default, as documented', async ({ fixture }) => {
    // It read `_meta.path` off the projection, found nothing, and fell back
    // to `/<collection>/<id>`.
    await tagged(fixture, "language: 'en'")
    await createBuilder({ root: fixture.dir }).build()

    const [record] = await fragments(join(fixture.dir, 'public/pagefind'))
    expect(record?.url).toBe('/a')
  })

  fixtureTest('points a hit at a file whose name has a # or a %', async ({ fixture }) => {
    // `/c#-guide` is the page `/c`, scrolled to `-guide`, and `/100%-free`
    // is not a URL a server can decode: both links were dead.
    await tagged(fixture, "language: 'en'")
    for (const name of ['c#-guide', '100%-free', 'caf\u00e9'])
      await fixture.write(`content/posts/${name}.md`, `---\ntitle: ${name}\ntags: []\n---\ntext`)
    await createBuilder({ root: fixture.dir }).build()

    const records = await fragments(join(fixture.dir, 'public/pagefind'))
    expect(records.map(record => record.url).sort()).toEqual(
      ['/100%25-free', '/a', '/c%23-guide', '/caf\u00e9'].sort()
    )
  })

  fixtureTest('names a document whose URL another one already has', async ({ fixture }) => {
    // `_meta.path` is unique within a collection, not across two, so the
    // default URL gives posts/hello and docs/hello both `/hello`. Pagefind
    // keeps one page per URL and drops the other without a word, and the
    // hook still said it had indexed both.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { pagefind } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const schema = z.object({ title: z.string(), content: z.string() })
const posts = defineCollection({ directory: 'content/posts', include: '**/*.md', schema })
const docs = defineCollection({ directory: 'content/docs', include: '**/*.md', schema })
export default defineConfig({
  collections: { posts, docs },
  afterBuild: pagefind({ collections: [posts, docs], fields: ['title', 'content'], store: ['title'], out: 'public/pagefind' })
})
`
    )
    await fixture.write('content/posts/hello.md', `---\ntitle: Post\n---\n${PROSE}`)
    await fixture.write('content/docs/hello.md', '---\ntitle: Doc\n---\nsnow on the ridge')
    await fixture.write('content/docs/other.md', '---\ntitle: Other\n---\nanother page')

    const logs: string[] = []
    const builder = createBuilder({ root: fixture.dir })
    builder.on(event => {
      if (event.type === 'log') logs.push(`${event.level}: ${event.message}`)
    })
    const result = await builder.build()
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])

    const warning = logs.find(line => line.startsWith('warn: pagefind'))
    expect(warning).toContain('docs/hello (/hello, as posts/hello)')
    expect(warning).toContain('`url`')
    expect(logs.find(line => line.startsWith('info: pagefind'))).toContain('indexed 2 document(s)')
    const records = await fragments(join(fixture.dir, 'public/pagefind'))
    expect(records.map(record => [record.url, record.meta.title])).toEqual([
      ['/hello', 'Post'],
      ['/other', 'Other']
    ])
  })

  fixtureTest('removes the pages an earlier build indexed', async ({ fixture }) => {
    // Pagefind names a page's file after its content, so an edited, deleted
    // or unpublished page left its old file in the public directory for good,
    // with its whole text in it: a draft indexed by `contentmap dev` went out
    // with the next deploy from that checkout.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { pagefind } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), draft: z.boolean().default(false), content: z.string() }),
  draft: post => post.draft
})
export default defineConfig({
  collections: { posts },
  afterBuild: pagefind({ collections: [posts], fields: ['title', 'content'], store: ['title'], filters: ['title'], out: 'public/pagefind' })
})
`
    )
    await fixture.write('content/a.md', `---\ntitle: Estuary\n---\n${PROSE}`)
    await fixture.write('content/b.md', '---\ntitle: Launch\ndraft: true\n---\nnot announced yet')
    await createBuilder({ root: fixture.dir, drafts: true }).build()

    const bundle = join(fixture.dir, 'public/pagefind')
    expect((await fragments(bundle)).map(record => record.url)).toEqual(['/a', '/b'])
    // Files Pagefind did not make are not ours to delete, wherever they are.
    await fixture.write('public/pagefind/notes.txt', 'mine')
    await fixture.write('public/pagefind/fragment/notes.txt', 'mine')

    await createBuilder({ root: fixture.dir }).build()

    const { readdir } = await import('node:fs/promises')
    const left = await readdir(bundle, { recursive: true })
    const made = (kind: string) => left.filter(name => name.endsWith(kind)).length
    expect([made('.pf_fragment'), made('.pf_index'), made('.pf_filter'), made('.pf_meta')]).toEqual(
      [1, 1, 1, 1]
    )
    expect(left.filter(name => name.endsWith('notes.txt'))).toHaveLength(2)
  })

  fixtureTest('coerces metadata Pagefind would otherwise reject', async ({ fixture }) => {
    // meta is strictly flat strings there, and frontmatter is full of numbers
    // and dates. Unguarded, Pagefind does not skip the record: the service
    // throws `invalid type: integer 3, expected a string` and the hook fails
    // the build — which is what the diagnostics assertion below is catching.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(CORE)}
import { pagefind } from ${JSON.stringify(SEARCH)}
import { z } from 'zod'
const posts = defineCollection({
  directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), date: z.coerce.date(), rank: z.number(), content: z.string() })
})
export default defineConfig({
  collections: { posts },
  afterBuild: pagefind({
    collections: [posts], fields: ['content'], store: ['title', 'date', 'rank'],
    out: 'public/pagefind'
  })
})
`
    )
    await fixture.write(
      'content/a.md',
      `---\ntitle: Estuary\ndate: 2026-01-02\nrank: 3\n---\n${PROSE}`
    )

    const logs: string[] = []
    const builder = createBuilder({ root: fixture.dir })
    builder.on(event => {
      if (event.type === 'log' && event.level === 'warn') logs.push(event.message)
    })
    const result = await builder.build()

    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([])
    // No record was refused for a non-string value.
    expect(logs.join('\n')).not.toContain('addCustomRecord')
  })
})
