import { describe, expect, it } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { mapLimit } from '../src/utils/limit.ts'
import { applySort } from '../src/builder.ts'
import { TransformCache } from '../src/cache/transforms.ts'
import { writeFileAtomic } from '../src/utils/fd.ts'
import { stableStringify } from '../src/utils/digest.ts'
import { cacheFileName, idFromPath, isIdentifier, isWithin, suggest } from '../src/utils/paths.ts'
import { splitFrontmatter, parseFrontmatterBlock } from '../src/parsers/frontmatter.ts'
import { frontmatterParser } from '../src/parsers/index.ts'
import { serialize, SerializeError, moduleNameFor } from '../src/write/serialize.ts'
import { dotPath } from '../src/validate/standard.ts'
import { collection } from '../src/runtime/index.ts'

describe('mapLimit', () => {
  it('preserves input order', async () => {
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async n => {
      await new Promise(r => setTimeout(r, n))
      return n * 10
    })
    expect(out).toEqual([50, 10, 40, 20, 30])
  })

  it('never exceeds the concurrency limit', async () => {
    let live = 0
    let peak = 0
    await mapLimit(
      Array.from({ length: 50 }, (_, i) => i),
      4,
      async () => {
        peak = Math.max(peak, ++live)
        await new Promise(r => setTimeout(r, 1))
        live--
        return null
      }
    )
    expect(peak).toBeLessThanOrEqual(4)
  })

  it('propagates the first rejection without unhandled rejections', async () => {
    await expect(
      mapLimit([1, 2, 3], 2, async n => {
        if (n === 2) throw new Error('boom')
        return n
      })
    ).rejects.toThrow('boom')
  })

  it('handles an empty input', async () => {
    expect(await mapLimit([], 4, async () => 1)).toEqual([])
  })

  it('still runs every item when the limit is not a number', async () => {
    // `Number(process.env.UNSET)` is NaN. Array.from({ length: NaN }) starts
    // no workers at all, so every result came back undefined and a build
    // reported 0 documents with exit code 0.
    expect(await mapLimit([1, 2, 3], Number.NaN, async n => n * 2)).toEqual([2, 4, 6])
  })
})

describe('TransformCache', () => {
  it('reads its file once for documents that start together', async () => {
    // Each of them read and parsed all of it: a warm build of 3,000 documents
    // took a gigabyte. A file that cannot be read is reported per read.
    const dir = await mkdtemp(join(tmpdir(), 'contentmap-transforms-'))
    try {
      await writeFile(join(dir, `${cacheFileName('posts')}.json`), '{ "a": ')
      const warnings: string[] = []
      const cache = new TransformCache(dir, 'config', message => warnings.push(message))
      const ids = ['a', 'b', 'c', 'd']
      const results = await Promise.all(
        ids.map(id => cache.through('posts', id, id, () => id + id))
      )
      expect(results).toEqual(['aa', 'bb', 'cc', 'dd'])
      expect(warnings).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('applySort', () => {
  it('sorts a corpus larger than the argument limit', () => {
    // The reordered entries were put back with `splice(0, n, ...sorted)`,
    // which passes every entry as an argument: past ~125k documents a
    // collection with `sort` died with "Maximum call stack size exceeded".
    const n = 200_000
    const entries = Array.from({ length: n }, (_, i) => ({
      id: String(i),
      data: { rank: n - i },
      meta: { id: String(i) }
    })) as unknown as Parameters<typeof applySort>[0]
    applySort(entries, (a, b) => (a['rank'] as number) - (b['rank'] as number))
    expect(entries).toHaveLength(n)
    expect(entries[0]!.id).toBe(String(n - 1))
    expect(entries[n - 1]!.id).toBe('0')
  })

  it('hands the comparator documents without the build-internal digest', () => {
    // Every other API strips `_meta.digest`, and the types say it is absent,
    // but a `sort` comparator was given the stored meta as it is.
    const entries = ['b', 'a'].map(id => ({
      id,
      data: { title: id },
      meta: { id, filePath: `${id}.md`, digest: `digest-of-${id}` }
    })) as unknown as Parameters<typeof applySort>[0]
    const seen: object[] = []
    applySort(entries, (a, b) => {
      seen.push(a._meta, b._meta)
      return a._meta.id < b._meta.id ? -1 : 1
    })
    expect(entries.map(e => e.id)).toEqual(['a', 'b'])
    expect(seen.length).toBeGreaterThan(0)
    for (const meta of seen) expect(meta).not.toHaveProperty('digest')
    // The stored entries keep it: the build still needs it.
    expect(entries[0]!.meta.digest).toBe('digest-of-a')
  })
})

describe('writeFileAtomic', () => {
  it('replaces the file whole and leaves no temp file behind', async () => {
    // Cache files were written in place, so a build killed mid-write left
    // half a JSON file for the next one to read.
    const dir = await mkdtemp(join(tmpdir(), 'contentmap-atomic-'))
    try {
      const path = join(dir, 'nested/cache.json')
      await Promise.all(Array.from({ length: 8 }, (_, i) => writeFileAtomic(path, `{"n":${i}}`)))
      expect(JSON.parse(await readFile(path, 'utf8'))).toHaveProperty('n')
      expect(await readdir(join(dir, 'nested'))).toEqual(['cache.json'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('cacheFileName', () => {
  it('gives every collection a file of its own', () => {
    const names = ['posts', '$posts', '_posts', 'po$ts', 'po_ts']
    expect(new Set(names.map(cacheFileName)).size).toBe(names.length)
    expect(cacheFileName('posts')).toBe('posts')
  })
})

describe('stableStringify', () => {
  it('tells apart values JSON writes alike, or cannot write', () => {
    const different: unknown[] = [
      undefined,
      null,
      Number.NaN,
      Infinity,
      1n,
      2n,
      {},
      new Map([['k', 1]]),
      new Map([['k', 2]]),
      new Set([1]),
      new Set([2]),
      /a/,
      /a/i,
      Buffer.from('a'),
      Buffer.from('b'),
      new Uint8Array([97]),
      new Float32Array([1])
    ]
    expect(new Set(different.map(v => stableStringify({ v: [v] }))).size).toBe(
      // `undefined`, in an array, is JSON's null.
      different.length - 1
    )
    expect(typeof stableStringify(undefined)).toBe('string')
    // Sorted inside them too.
    expect(stableStringify(new Map([['k', { b: 1, a: 2 }]]))).toBe(
      stableStringify(new Map([['k', { a: 2, b: 1 }]]))
    )
  })

  it('leaves what JSON can hold as it was, so stored cache keys stay valid', () => {
    expect(stableStringify({ b: [1, 'x', null, true], a: new Date(0) })).toBe(
      '{"a":"1970-01-01T00:00:00.000Z","b":[1,"x",null,true]}'
    )
  })

  it('is insensitive to key order', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(
      stableStringify({ a: { c: 3, d: 2 }, b: 1 })
    )
  })
  it('preserves array order', () => {
    expect(stableStringify([3, 1, 2])).toBe('[3,1,2]')
  })
})

describe('paths', () => {
  it('derives ids, stripping extension and trailing /index', () => {
    expect(idFromPath('posts/hello.md')).toBe('posts/hello')
    expect(idFromPath('posts/intro/index.md')).toBe('posts/intro')
    expect(idFromPath('index.md')).toBe('')
  })
  it('validates identifiers', () => {
    expect(isIdentifier('posts')).toBe(true)
    expect(isIdentifier('my-posts')).toBe(false)
    expect(isIdentifier('1posts')).toBe(false)
  })
  it('suggests near misses only', () => {
    expect(suggest('catgeory', ['category', 'title'])).toBe('category')
    expect(suggest('zzzzzzzz', ['category', 'title'])).toBeUndefined()
  })
})

describe('isWithin', () => {
  it('treats another Windows drive as outside', () => {
    // `relative('C:\\out', 'D:\\x')` is the absolute `D:\\x`, which neither
    // starts with `..` nor with a separator. The watcher's copy of this check
    // took it as inside the output directory and ignored the event.
    expect(isWithin('C:\\out', 'D:\\x\\a.md', win32)).toBe(false)
    expect(isWithin('C:\\out', 'C:\\out\\posts\\a.js', win32)).toBe(true)
    expect(isWithin('C:\\out', 'C:\\out', win32)).toBe(true)
    expect(isWithin('C:\\out', 'C:\\content\\a.md', win32)).toBe(false)
  })

  it('treats a child folder whose name starts with two dots as inside', () => {
    // `rel.startsWith('..')` took the folder `..drafts` for the parent's
    // parent, so an asset or an emitted file under it counted as outside.
    expect(isWithin('/site', '/site/..drafts/a.md', posix)).toBe(true)
    expect(isWithin('/site', '/site/..a', posix)).toBe(true)
    expect(isWithin('/site', '/site/...', posix)).toBe(true)
    expect(isWithin('C:\\site', 'C:\\site\\..drafts\\a.md', win32)).toBe(true)
    // A real climb is still outside, on both platforms.
    expect(isWithin('/site', '/other/a.md', posix)).toBe(false)
    expect(isWithin('/site/a', '/site', posix)).toBe(false)
    expect(isWithin('C:\\site\\a', 'C:\\site\\b\\x.md', win32)).toBe(false)
    expect(isWithin('C:\\site', 'D:\\site\\..drafts\\a.md', win32)).toBe(false)
  })
})

describe('frontmatter', () => {
  it('splits YAML frontmatter', () => {
    const r = splitFrontmatter('---\ntitle: Hi\n---\nBody')
    expect(r.format).toBe('yaml')
    expect(r.raw).toBe('title: Hi')
    expect(r.body).toBe('Body')
  })

  it('splits TOML and JSON frontmatter', () => {
    expect(splitFrontmatter('+++\ntitle = "Hi"\n+++\nB').format).toBe('toml')
    expect(splitFrontmatter(';;;\n{"title":"Hi"}\n;;;\nB').format).toBe('json')
  })

  it('handles a document with no frontmatter', () => {
    const r = splitFrontmatter('# Just a body')
    expect(r.raw).toBeNull()
    expect(r.body).toBe('# Just a body')
  })

  it('strips a BOM', () => {
    expect(splitFrontmatter('﻿---\na: 1\n---\nB').raw).toBe('a: 1')
  })

  it('recognises an empty block', () => {
    // `---\n---` has no line between the fences, which the pattern required,
    // so both fences and everything after were handed over as the body.
    for (const [source, body] of [
      ['---\n---\nBody', 'Body'],
      ['---\r\n---\r\nBody', 'Body'],
      ['---\n---', ''],
      ['+++\n+++\nB', 'B'],
      [';;;\n;;;\nB', 'B']
    ] as const) {
      const r = splitFrontmatter(source)
      expect(r.raw, JSON.stringify(source)).toBe('')
      expect(r.body, JSON.stringify(source)).toBe(body)
    }
  })

  it('handles CRLF line endings', () => {
    expect(splitFrontmatter('---\r\ntitle: Hi\r\n---\r\nBody').raw).toBe('title: Hi')
  })

  // The reason we do not use gray-matter: it pins js-yaml@3 (YAML 1.1), where
  // 01234 parses as octal 668, 12:30 as sexagesimal 750, and NO as false.
  it('does not corrupt YAML 1.1 ambiguities', () => {
    const data = parseFrontmatterBlock('zip: "01234"\ntime: "12:30"\ncountry: "NO"', 'yaml')
    expect(data['zip']).toBe('01234')
    expect(data['time']).toBe('12:30')
    expect(data['country']).toBe('NO')
  })

  describe('that would be lost', () => {
    const parse = (content: string) => frontmatterParser.parse({ content, path: 'a.md' })

    for (const [name, content] of [
      ['YAML', '---\ntitle: Secret\ndraft: true\n\nNot ready.\n'],
      ['a closing line that is too long', '---\ntitle: Secret\n----\n\nNot ready.\n'],
      ['Windows line ends', '---\r\ntitle: Secret\r\n\r\nNot ready.\r\n'],
      ['TOML', '+++\ntitle = "Secret"\n\nNot ready.\n'],
      ['JSON', ';;;\n{ "title": "Secret" }\n\nNot ready.\n']
    ] as const) {
      it(`is an error when it is not closed: ${name}`, () => {
        expect(() => parse(content)).toThrow(/is not closed/)
      })
    }

    it('is an error below an empty line, and names the line', () => {
      expect(() => parse('\n\n---\ntitle: Secret\n---\n\nNot ready.\n')).toThrow(
        expect.objectContaining({
          message: 'Frontmatter has to begin on the first line of the file',
          line: 3
        })
      )
    })

    it('is not seen in a file that begins with a rule', () => {
      for (const content of [
        '---\n\nNote: this page is old.\n',
        '---\n# Heading\n',
        '---\nJust text.\n',
        '---\nhttps://example.com\n',
        '---',
        'Text\n\n---\ntitle: in the middle\n',
        '```yaml\n---\ntitle: in code\n```\n'
      ]) {
        expect(parse(content)).toMatchObject({ data: {}, body: content.trim() })
      }
    })
  })

  it('rejects non-mapping frontmatter', () => {
    expect(() => parseFrontmatterBlock('- a\n- b', 'yaml')).toThrow(/must be a mapping/)
  })
})

describe('serialize', () => {
  it('round-trips rich types', () => {
    const code = serialize({
      d: new Date('2026-01-01T00:00:00.000Z'),
      m: new Map([['a', 1]]),
      s: new Set([1, 2]),
      b: 10n,
      r: /ab+c/gi,
      u: undefined,
      n: null
    })
    const value = eval(`(${code})`) as Record<string, unknown>
    expect(value['d']).toBeInstanceOf(Date)
    expect(value['m']).toBeInstanceOf(Map)
    expect(value['s']).toBeInstanceOf(Set)
    expect(value['b']).toBe(10n)
    expect(value['r']).toBeInstanceOf(RegExp)
    expect(value['n']).toBeNull()
  })

  it('quotes keys that are not identifiers', () => {
    expect(serialize({ 'a-b': 1 })).toContain('"a-b"')
  })

  it('rejects functions and class instances with a path', () => {
    expect(() => serialize({ a: { b: () => 1 } })).toThrow(SerializeError)
    class Thing {}
    expect(() => serialize({ t: new Thing() })).toThrow(/Class instances/)
  })

  it('detects cycles', () => {
    const a: Record<string, unknown> = {}
    a['self'] = a
    expect(() => serialize(a)).toThrow(/Circular/)
  })

  it('makes safe module names', () => {
    expect(moduleNameFor('a/b')).toBe('a__b')
    expect(moduleNameFor('2024/post')).toBe('_2024__post')
  })

  it('writes a key named __proto__ as a field', () => {
    // `__proto__: v` and `"__proto__": v` both set the literal's prototype.
    const code = serialize(JSON.parse('{ "a": 1, "__proto__": { "polluted": true } }'))
    const out = new Function(`return ${code}`)() as Record<string, unknown>
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toEqual({ polluted: true })
  })

  it('digests a key named __proto__', () => {
    // Copied by assignment it vanished from the digest, so two inputs that
    // differ only there shared a cache key.
    expect(stableStringify(JSON.parse('{ "__proto__": { "x": 1 } }'))).not.toBe(
      stableStringify(JSON.parse('{ "__proto__": { "x": 2 } }'))
    )
  })
})

describe('dotPath', () => {
  it('renders nested and indexed paths', () => {
    expect(dotPath(['nested', 'deep'])).toBe('nested.deep')
    expect(dotPath(['list', 0, 'a'])).toBe('list[0].a')
  })
  // content-collections interpolates the raw array here, printing
  // "[object Object]" for every valibot issue.
  it('handles the PathSegment object form', () => {
    expect(dotPath([{ key: 'a' }, { key: 0 }, { key: 'b' }])).toBe('a[0].b')
  })
  it('returns undefined for empty or symbol paths', () => {
    expect(dotPath([])).toBeUndefined()
    expect(dotPath(undefined)).toBeUndefined()
    expect(dotPath([Symbol('x')])).toBeUndefined()
  })
})

describe('runtime Query', () => {
  const rows = [
    { _meta: { id: 'a' }, title: 'Alpha', n: 2 },
    { _meta: { id: 'b' }, title: 'Beta', n: 1 },
    { _meta: { id: 'c' }, title: 'Gamma', n: 3 }
  ]
  const withModules = () =>
    collection<Record<string, unknown>>(rows, {
      a: async () => ({ default: { ...rows[0], body: 'A body' } })
    })

  it('narrows projections and keeps _meta for identity', () => {
    const projected = withModules().select('title').all()[0]!
    expect(Object.keys(projected).sort()).toEqual(['_meta', 'title'])
  })

  it('chains where/sortBy/limit/skip without mutating the source', () => {
    const q = withModules()
    expect(q.where({ n: 1 }).count()).toBe(1)
    expect(
      q
        .sortBy('n')
        .all()
        .map(r => r['title'])
    ).toEqual(['Beta', 'Alpha', 'Gamma'])
    expect(q.sortBy('n', 'desc').first()?.['title']).toBe('Gamma')
    expect(q.limit(2).count()).toBe(2)
    expect(q.skip(2).ids()).toEqual(['c'])
    // the original query is untouched
    expect(q.count()).toBe(3)
  })

  it('hands back a copy, so mutating a result cannot change later queries', () => {
    // all() returned the backing array itself whenever nothing was selected,
    // so sorting or popping the result rewrote the collection for every later
    // query on the page. A fresh array here keeps the shared `rows` intact even
    // while the bug is present.
    const q = collection<Record<string, unknown>>([...rows], {})
    q.all().pop()
    expect(q.count()).toBe(3)
    q.all().sort((a, b) => String(b['title']).localeCompare(String(a['title'])))
    expect(q.first()?.['title']).toBe('Alpha')
    // A filtered query holds its own array, and leaked it the same way.
    const some = q.where(r => r['n'] !== 2)
    some.all().length = 0
    expect(some.ids()).toEqual(['b', 'c'])
  })

  it('compares Dates by time in where, groupBy and sortBy', () => {
    // Every Date is its own object, so `!==` and Map keys compared identity:
    // where({ date }) matched nothing, groupBy put each equal date in its own
    // group, and sortBy's comparator called two equal dates both greater than
    // each other, which reversed ties when sorting descending.
    const day = (s: string) => new Date(s)
    const q = collection<Record<string, unknown>>(
      [
        { _meta: { id: 'a' }, date: day('2024-01-01') },
        { _meta: { id: 'b' }, date: day('2024-01-01') },
        { _meta: { id: 'c' }, date: day('2023-01-01') },
        { _meta: { id: 'd' }, date: day('2024-01-01') }
      ],
      {}
    )
    const idsOf = (rows: Record<string, unknown>[]) =>
      rows.map(r => (r['_meta'] as { id: string }).id)

    expect(q.where({ date: day('2024-01-01') }).ids()).toEqual(['a', 'b', 'd'])
    expect(q.where({ date: day('2025-01-01') }).count()).toBe(0)

    const groups = q.groupBy('date')
    expect([...groups.values()].map(idsOf)).toEqual([['a', 'b', 'd'], ['c']])
    // Still keyed by a Date, as the type says.
    expect([...groups.keys()].every(k => k instanceof Date)).toBe(true)

    expect(q.sortBy('date').ids()).toEqual(['c', 'a', 'b', 'd'])
    expect(q.sortBy('date', 'desc').ids()).toEqual(['a', 'b', 'd', 'c'])
  })

  it('loads every document of a bundle without reading the index for each', async () => {
    let reads = 0
    const rows = Array.from({ length: 500 }, (_, i) => ({
      get _meta() {
        reads += 1
        return { id: String(i) }
      }
    }))
    const all = await collection<(typeof rows)[number]>(rows, {}).loadAll()
    expect(all).toEqual(rows)
    expect(all[499]).toBe(rows[499])
    // It was the sum of 1 to 500, and as many again for the ids.
    expect(reads).toBeLessThan(5_000)
  })

  it('sorts around a value that has no order', () => {
    // NaN is neither less nor greater, so the comparator contradicted itself
    // and the rows around one were left as they were.
    const sorted = (values: unknown[], direction?: 'asc' | 'desc') =>
      collection<{ n: unknown; _meta: { id: string } }>(
        values.map((n, i) => ({ n, _meta: { id: String(i) } })),
        {}
      )
        .sortBy('n', direction)
        .ids()
        .join()
    expect(sorted([3, Number.NaN, 1, 2, Number.NaN, 0])).toBe('5,2,3,0,1,4')
    expect(sorted([3, Number.NaN, 1, 2, Number.NaN, 0], 'desc')).toBe('0,3,2,5,1,4')
    const dates = ['2024', 'x', '2022', '2023', '2021'].map(date => new Date(date))
    expect(sorted(dates)).toBe('4,2,3,0,1')
    // Ties, so in the order they were in.
    expect(sorted([null, undefined, null, undefined, 1])).toBe('4,0,1,2,3')
    expect(sorted([undefined, null, 1, undefined], 'desc')).toBe('2,0,1,3')
  })

  it('sorts null and undefined last', () => {
    const q = collection<Record<string, unknown>>(
      [
        { _meta: { id: 'a' }, n: 2 },
        { _meta: { id: 'b' }, n: null },
        { _meta: { id: 'c' }, n: 1 }
      ],
      {}
    )
    expect(q.sortBy('n').ids()).toEqual(['c', 'a', 'b'])
  })

  it('sorts by a field that was not selected', () => {
    // select() records a projection and applies it once, at the terminal call,
    // so the rows still carry every index field while sorting. "Give me title
    // and slug, newest first" is the ordinary way to ask.
    const ordered = withModules().select('title').sortBy('n', 'desc').all()

    expect(ordered.map(r => r['title'])).toEqual(['Gamma', 'Alpha', 'Beta'])
    // The projection still applied. `_meta` always survives it, because ids()
    // and load() are reachable from any projected query.
    expect(Object.keys(ordered[0] ?? {}).sort()).toEqual(['_meta', 'title'])
  })

  it('groups by a field that was not selected', () => {
    // Reading the group key after projection put every row into a single
    // `undefined` group — a wrong answer rather than an error.
    const groups = withModules().select('title').groupBy('n')

    expect([...groups.keys()].sort()).toEqual([1, 2, 3])
    expect(
      [...groups.values()].every(rows => 'title' in (rows[0] ?? {}) && !('n' in (rows[0] ?? {})))
    ).toBe(true)
  })

  it('filters on a field that was not selected', () => {
    const found = withModules().select('title').where({ n: 1 }).all()

    expect(found.map(r => r['title'])).toEqual(['Beta'])
    expect(found.every(r => !('n' in r))).toBe(true)
  })

  it('groups by a field', () => {
    const groups = withModules().groupBy('n')
    expect(groups.size).toBe(3)
  })

  it('loads via a module when one exists', async () => {
    expect((await withModules().load('a'))['body']).toBe('A body')
  })

  // bundle output inlines documents and emits no modules
  it('falls back to the inlined row when there is no module', async () => {
    const bundled = collection<Record<string, unknown>>(rows, {})
    expect((await bundled.load('b'))['title']).toBe('Beta')
  })

  it('throws a named error for an unknown id', async () => {
    await expect(withModules().load('nope')).rejects.toThrow(/no document with id "nope"/)
  })

  it('does not take Object.prototype members for document ids', async () => {
    // `modules` is a plain object, so `modules.constructor` found Object
    // itself: load('constructor') resolved to undefined, 'hasOwnProperty'
    // threw a TypeError and '__proto__' said "loader is not a function".
    // Bundle output has no modules at all and hit the same lookup.
    const ids = ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__']
    for (const q of [withModules(), collection<Record<string, unknown>>(rows, {})]) {
      for (const id of ids) {
        await expect(q.load(id)).rejects.toThrow(`no document with id "${id}"`)
      }
    }
  })

  it('still loads a document whose id is an Object.prototype name', async () => {
    const q = collection<Record<string, unknown>>([{ _meta: { id: 'constructor' }, title: 'C' }], {
      constructor: async () => ({ default: { title: 'C', body: 'full' } })
    })
    expect((await q.load('constructor'))['body']).toBe('full')
  })

  it('survives projection before load', async () => {
    const q = withModules().select('title')
    expect(q.ids()).toEqual(['a', 'b', 'c'])
    expect((await q.load('a'))['body']).toBe('A body')
  })
})
