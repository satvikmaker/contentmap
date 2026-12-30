import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { FSWatcher } from 'chokidar'
import { createBuilder } from '../src/builder.ts'
import { resolveConfig } from '../src/config/resolve.ts'
import type { BuildResult } from '../src/types.ts'
import { coveredByCollections, reportErrors, startWatch } from '../src/watch/index.ts'
import { fixtureTest, type Fixture } from './helpers.ts'

const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

const CONFIG = `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { posts } })
`

/**
 * Watcher events come from the OS, so these tests use real time: never fake
 * timers, never a bare sleep.
 *
 * The window is generous because filesystem-event latency scales with machine
 * load, and this file runs alongside ten others. That is not the same as
 * retrying — each assertion must still become true exactly once, and a genuinely
 * missed rebuild still fails. Measured in isolation, every case settles in well
 * under a second.
 */
const WINDOW = 30_000

const until = async (fn: () => Promise<void> | void, context?: () => string): Promise<void> => {
  try {
    await vi.waitFor(fn, { timeout: WINDOW, interval: 25 })
  } catch (error) {
    // A timeout says only "it never became true", which cannot distinguish a
    // watcher that saw nothing from a rebuild that ran and wrote the wrong
    // thing. Both failed identically in CI on Windows and macOS, with the same
    // message either way.
    if (!context) throw error
    throw new Error(`${(error as Error).message}\n\nwatcher activity:\n${context()}`)
  }
}

/**
 * A write that runs at most once every `ms`, for a retry loop that has to keep
 * re-writing.
 *
 * These loops rewrite because a watcher is not reliably live the instant it
 * says it is, so the first write after registering can be lost. Doing it on
 * every 25ms poll fixes that and buys a worse problem: the writes outpace the
 * debounced rebuild, which restarts on each one and never reaches the point of
 * writing output. That is a livelock, and on a slow Windows runner it looked
 * exactly like a watcher that had seen nothing — the recorded activity showed
 * change, build, change, build for the full thirty seconds with the output
 * never once updating.
 */
function periodically(ms: number): (write: () => Promise<unknown>) => Promise<void> {
  let last = 0
  return async write => {
    if (Date.now() - last < ms) return
    last = Date.now()
    await write()
  }
}

/** Records what the builder saw, so a timeout can say which half broke. */
function record(builder: ReturnType<typeof createBuilder>): () => string {
  const seen: string[] = []
  builder.on(event => {
    if (event.type === 'watch:change') seen.push(`  change ${event.path}`)
    if (event.type === 'build:start') seen.push('  build:start')
    if (event.type === 'build:end') {
      seen.push(`  build:end  ${event.result.documents} doc(s), ${event.result.errors} error(s)`)
    }
    // The watcher swallows a failed rebuild by design — the next save is
    // usually the fix — so without this a rebuild that threw looks exactly
    // like one that hung. On Windows that distinction was the whole answer.
    if (event.type === 'log' && event.level !== 'debug') {
      seen.push(`  ${event.level}: ${event.message}`)
    }
  })
  return () => (seen.length === 0 ? '  (nothing — the watcher never fired)' : seen.join('\n'))
}

describe('watch mode', { timeout: 60_000 }, () => {
  fixtureTest('never runs two builds at once, even on a slow transform', async ({ fixture }) => {
    // The burst test below cannot fail on its own: twenty writes land fast
    // enough that any implementation coalesces them, and each build finishes
    // before the next event arrives, so `peak` stays 1 even with the mutex
    // removed. This one holds a build open long enough for more events to
    // arrive during it, which is the only condition under which overlap is
    // possible at all.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async doc => {
    await new Promise(r => setTimeout(r, 150))
    return doc
  }
})
export default defineConfig({ collections: { posts } })
`
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const activity = record(builder)

    let inflight = 0
    let peak = 0
    let rebuilds = 0
    builder.on(e => {
      if (e.type === 'build:start') peak = Math.max(peak, ++inflight)
      if (e.type === 'build:end') {
        inflight--
        rebuilds++
      }
    })
    const before = rebuilds

    await builder.watch({ debounce: 10 })
    try {
      // Spread across the 150ms transform, so later writes land while a build
      // is genuinely in flight.
      for (let i = 0; i < 6; i++) {
        await writeFile(join(fixture.dir, 'content/a.md'), `---\ntitle: Edit ${i}\n---\nx`)
        await new Promise(r => setTimeout(r, 40))
      }
      // Waiting for rebuilds rather than for a particular edit. Coalescing
      // means a later write can supersede an earlier one before it is ever
      // built, so which edit lands is not a property this can assert — only
      // that rebuilds happened, and that none of them overlapped.
      await until(() => {
        expect(rebuilds).toBeGreaterThan(before)
      }, activity)

      expect(peak, 'two builds ran at once').toBe(1)
    } finally {
      await builder.close()
    }
  })
  fixtureTest('rebuilds when a file changes', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/a.md', '---\ntitle: First\n---\nx')

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    await builder.watch({ debounce: 20 })
    try {
      await fixture.write('content/a.md', '---\ntitle: Second\n---\nx')
      await until(async () => {
        const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
        expect(doc).toContain('Second')
      })
    } finally {
      await builder.close()
    }
  })

  fixtureTest('picks up an added file and drops a deleted one', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const activity = record(builder)
    await builder.watch({ debounce: 20 })
    try {
      // Rewritten periodically. `watch()` waits for chokidar to be ready,
      // but a single `add` event created immediately afterwards can still be
      // dropped — fsevents on macOS is where this showed up. The guarantee is
      // that a file added while watching gets picked up, not that the first
      // event after ready is never lost. A file that never appears at all
      // still fails here.
      const readd = periodically(2_000)
      await until(async () => {
        await readd(() => writeFile(join(fixture.dir, 'content/b.md'), '---\ntitle: B\n---\nx'))
        const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
        expect(index).toContain('"b"')
      }, activity)

      // A deletion cannot be repeated, so this half stays a single event. It
      // is the genuine guarantee: an unlink that never arrives means a deleted
      // document keeps being served, and nudging some other file to force a
      // rebuild would hide exactly that.
      await rm(join(fixture.dir, 'content/a.md'))
      await until(async () => {
        const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
        expect(index).not.toContain('"a"')
      }, activity)
    } finally {
      await builder.close()
    }
  })

  fixtureTest('notices what was saved before it began to watch', async ({ fixture }) => {
    // Every dev session builds first and watches then. What was saved in
    // between, while the first build ran, sent no event anyone heard.
    const data = JSON.stringify(join(fixture.dir, 'data.txt'))
    await fixture.write(
      'contentmap.config.ts',
      `import { readFileSync } from 'node:fs'
import { VERSION } from './version.mjs'
const posts = {
  directory: 'content', include: '*.md',
  schema: { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } },
  transform: (doc, ctx) => {
    ctx.addWatchFile(${data})
    return { ...doc, data: readFileSync(${data}, 'utf8'), version: VERSION }
  }
}
export default { collections: { posts } }
`
    )
    await fixture.write('version.mjs', 'export const VERSION = 1\n')
    await fixture.write('data.txt', 'one')
    for (const id of ['a', 'b']) await fixture.write(`content/${id}.md`, `---\ntitle: ${id}\n---\n`)

    const saved: Record<string, () => Promise<unknown>> = {
      'an edit': () => fixture.write('content/a.md', '---\ntitle: edited\n---\n'),
      'a new file': () => fixture.write('content/c.md', '---\ntitle: new\n---\n'),
      'a deleted file': () => rm(join(fixture.dir, 'content/b.md')),
      'a watched file': () => fixture.write('data.txt', 'two'),
      'an import of the config': () => fixture.write('version.mjs', 'export const VERSION = 2\n')
    }
    const watcher = Object.assign(new EventEmitter(), { add: () => {}, unwatch: () => {} })
    const options = { watcher: watcher as unknown as FSWatcher, debounce: 1 }
    for (const [what, save] of Object.entries(saved)) {
      const builder = createBuilder({ root: fixture.dir })
      try {
        await builder.build()
        const before = JSON.stringify(builder.documentsOf('posts'))
        await new Promise(resolve => setTimeout(resolve, 20))
        await save()
        await builder.watch(options)
        await vi.waitFor(
          () => expect(JSON.stringify(builder.documentsOf('posts')), what).not.toBe(before),
          { timeout: 5_000 }
        )
      } finally {
        await builder.close()
      }
    }

    // And does not build again when there was nothing.
    const builder = createBuilder({ root: fixture.dir })
    try {
      await builder.build()
      let builds = 0
      builder.on(event => void (event.type === 'build:start' && builds++))
      const replayed = builds
      await builder.watch(options)
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(builds).toBe(replayed)
    } finally {
      await builder.close()
    }
  })

  fixtureTest('watches what comes back, or was not there yet', async ({ fixture }) => {
    // chokidar does not look again at a path that was not there, or that went
    // away. A folder made after dev had started was never seen, and after a
    // `git checkout` of a branch without the content and back, nothing was.
    await fixture.write(
      'contentmap.config.mjs',
      `const schema = { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } }
export default { collections: { posts: { directory: 'content/posts', include: '*.md', schema } } }`
    )
    const builder = createBuilder({ root: fixture.dir })
    const activity = record(builder)
    const titles = (): unknown[] => builder.documentsOf('posts').map(d => d['title'])
    const post = (title: string) =>
      fixture.write('content/posts/a.md', `---\ntitle: ${title}\n---\nx`)
    const shows = (title: string) => until(() => expect(titles()).toEqual([title]), activity)
    const edit = async (title: string): Promise<void> => {
      const touch = periodically(2_000)
      await until(async () => {
        await touch(() => post(title))
        expect(titles()).toEqual([title])
      }, activity)
    }
    try {
      await builder.build()
      await builder.watch({ debounce: 20 })

      // One write each: a page made with its folder is written once.
      await post('first page')
      await shows('first page')
      await edit('edited')

      await rm(join(fixture.dir, 'content'), { recursive: true })
      await until(() => expect(titles()).toEqual([]), activity)
      await post('restored')
      await shows('restored')
      await edit('edited again')

      // Deleted and made again in one go, it was never seen to be missing.
      rmSync(join(fixture.dir, 'content'), { recursive: true })
      mkdirSync(join(fixture.dir, 'content/posts'), { recursive: true })
      writeFileSync(join(fixture.dir, 'content/posts/a.md'), '---\ntitle: replaced\n---\nx')
      await shows('replaced')
      const touch = periodically(2_000)
      await until(async () => {
        await touch(() => fixture.write('content/posts/b.md', '---\ntitle: new\n---\nx'))
        expect(titles()).toEqual(['replaced', 'new'])
      }, activity)
    } finally {
      await builder.close()
    }
  })

  fixtureTest('coalesces a burst of writes into very few builds', async ({ fixture }) => {
    // content-collections has no debounce, queue or mutex: ten rapid writes
    // there produced ten concurrent builds all writing the same files.
    await fixture.write('contentmap.config.ts', CONFIG)
    for (let i = 0; i < 20; i++) {
      await fixture.write(`content/p${i}.md`, `---\ntitle: P${i}\n---\nx`)
    }

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const activity = record(builder)

    let builds = 0
    let inflight = 0
    let peak = 0
    builder.on(e => {
      if (e.type === 'build:start') {
        builds++
        peak = Math.max(peak, ++inflight)
      }
      if (e.type === 'build:end') inflight--
    })
    // Subscribing replays the buffered history, so the initial build is already
    // counted. Measure from here.
    const baseline = builds

    await builder.watch({ debounce: 30 })
    try {
      // Issued together rather than awaited one at a time. Serial writes are
      // only a burst on a machine fast enough to finish them inside one
      // debounce window; on a loaded runner each write became its own window
      // and the premise of the test quietly stopped holding.
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          writeFile(join(fixture.dir, `content/p${i}.md`), `---\ntitle: Edited ${i}\n---\nx`)
        )
      )
      await until(async () => {
        const doc = await readFile(join(fixture.dir, '.contentmap/posts/p19.js'), 'utf8')
        expect(doc).toContain('Edited 19')
      }, activity)

      expect(peak, 'builds must never overlap').toBe(1)
      const rebuilds = builds - baseline
      // Coalescing is the claim, not an exact count: the filesystem may still
      // deliver the twenty events across a couple of windows. Anything near
      // twenty would mean no coalescing at all, which is the regression worth
      // catching — content-collections produced one build per write.
      expect(rebuilds, `20 writes produced ${rebuilds} rebuilds`).toBeLessThanOrEqual(5)
    } finally {
      await builder.close()
    }
  })

  fixtureTest('never rebuilds in response to its own output', async ({ fixture }) => {
    // Watching the output directory is an infinite loop: build writes, watcher
    // fires, build writes.
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()

    let builds = 0
    builder.on(e => {
      if (e.type === 'build:start') builds++
    })
    await builder.watch({ debounce: 20 })
    try {
      await fixture.write('content/a.md', '---\ntitle: B\n---\nx')
      await until(async () => {
        const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
        expect(doc).toContain('"B"')
      })
      // A write can produce more than one filesystem event, so an extra
      // rebuild is not itself a fault — the output is byte-identical and the
      // writer skips it. What must never happen is a loop: the build writing
      // into a directory it also watches. Settle, then require two consecutive
      // quiet windows.
      let quiet = 0
      let last = builds
      for (let i = 0; i < 20 && quiet < 2; i++) {
        await new Promise(r => setTimeout(r, 250))
        if (builds === last) quiet++
        else {
          quiet = 0
          last = builds
        }
      }
      expect(quiet, `build count never settled (still ${builds})`).toBe(2)
    } finally {
      await builder.close()
    }
  })

  fixtureTest(
    'classify() is the rule the watcher applies to its own events',
    async ({ fixture }) => {
      // A host that takes the events itself (the Astro loader) asks the handle,
      // so it skips what only the builder knows about: a file an afterBuild
      // hook wrote into a collection directory.
      await fixture.write(
        'contentmap.config.ts',
        CONFIG.replace(
          'defineConfig({ collections: { posts } })',
          "defineConfig({ collections: { posts }, afterBuild: async ctx => { await ctx.writeFile('content/built.json', '{}') } })"
        )
      )
      await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
      const builder = createBuilder({ root: fixture.dir })
      await builder.build()
      const inert = { on: () => inert, off: () => inert, unwatch: () => inert, add: () => inert }
      const handle = await builder.watch({ watcher: inert as never })
      try {
        const at = (path: string) => handle.classify(join(fixture.dir, path))
        expect(at('contentmap.config.ts')).toBe('config')
        expect(at('content/a.md')).toBe('content')
        expect(at('content/new.md')).toBe('content')
        expect(at('content/built.json')).toBeUndefined()
        expect(at('.contentmap/posts/a.js')).toBeUndefined()
        expect(at('content/.obsidian/workspace.json')).toBeUndefined()
        expect(at('README.md')).toBeUndefined()
      } finally {
        await builder.close()
      }
    }
  )

  fixtureTest('keeps the last good output when the config breaks', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const good = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')

    const warnings: string[] = []
    builder.on(e => {
      if (e.type === 'log' && e.level === 'warn') warnings.push(e.message)
    })

    await builder.watch({ debounce: 20 })
    try {
      // A config saved mid-edit is usually a syntax error the next keystroke fixes.
      await writeFile(join(fixture.dir, 'contentmap.config.ts'), 'export default defineConfig({\n')
      await until(() => expect(warnings.some(w => w.includes('config reload failed'))).toBe(true))
      expect(await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')).toBe(good)
    } finally {
      await builder.close()
    }
  })

  fixtureTest('closing releases the watcher', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const handle = await builder.watch({ debounce: 20 })
    expect(handle.paths.length).toBeGreaterThan(0)

    // Subscribe BEFORE closing: a late subscriber is replayed the buffered
    // history, which would count the initial build.
    let builds = 0
    builder.on(e => {
      if (e.type === 'build:start') builds++
    })
    await builder.close()
    const atClose = builds

    await fixture.write('content/a.md', '---\ntitle: After close\n---\nx')
    await new Promise(r => setTimeout(r, 300))
    // A leaked watcher is the usual cause of a hanging test run.
    expect(builds).toBe(atClose)
  })
})

describe('refreshContent', { timeout: 60_000 }, () => {
  fixtureTest('refetches a remote collection on demand', async ({ fixture }) => {
    const first = JSON.stringify({ items: [{ slug: 'a', title: 'One' }] })
    const second = JSON.stringify({ items: [{ slug: 'a', title: 'Two' }] })
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}
import { z } from 'zod'
let n = 0
const news = defineCollection({
  name: 'news',
  loader: http({
    url: 'https://x.invalid/n',
    select: p => p.items,
    id: r => r.slug,
    // A window this long would normally prevent any refetch.
    revalidate: { seconds: 3600 },
    fetch: async () => { n++; return new Response(n === 1 ? ${JSON.stringify(first)} : ${JSON.stringify(second)}, { status: 200 }) }
  }),
  schema: z.object({ slug: z.string(), title: z.string() })
})
export default defineConfig({ collections: { news } })
`
    )

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    expect(await readFile(join(fixture.dir, '.contentmap/news/a.js'), 'utf8')).toContain('One')

    // A plain rebuild stays inside the revalidate window.
    await builder.build()
    expect(await readFile(join(fixture.dir, '.contentmap/news/a.js'), 'utf8')).toContain('One')

    // An explicit refresh ignores it — this is what a CMS webhook calls.
    const refreshed = await builder.refreshContent({ loaders: ['news'] })
    expect(refreshed.errors).toBe(0)
    expect(await readFile(join(fixture.dir, '.contentmap/news/a.js'), 'utf8')).toContain('Two')
  })

  fixtureTest('refetches every remote collection when none is named', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, defineLoader } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const remote = () => {
  let fetches = 0
  return defineCollection({
    loader: defineLoader({
      name: 'counted',
      load: ctx => ({
        fromCache: false,
        records: [{ id: 'x', data: { n: ctx.forced ? ++fetches : fetches }, digest: String(fetches) }]
      })
    }),
    schema: z.object({ n: z.number() })
  })
}
export default defineConfig({ collections: { news: remote(), jobs: remote() } })
`
    )
    const builder = createBuilder({ root: fixture.dir })
    const warnings: string[] = []
    builder.on(e => void (e.type === 'log' && e.level === 'warn' && warnings.push(e.message)))
    const seen = () => ['news', 'jobs'].map(name => builder.documentsOf(name)[0]?.['n'])

    // The first thing a server does may well be a refresh.
    await builder.refreshContent()
    expect(seen()).toEqual([1, 1])
    await builder.build()
    expect(seen()).toEqual([1, 1])
    await builder.refreshContent()
    expect(seen()).toEqual([2, 2])
    await builder.refreshContent({ loaders: ['jobs'] })
    expect(seen()).toEqual([2, 3])
    expect(warnings).toEqual([])
    await builder.refreshContent({ loaders: ['job'] })
    expect(seen()).toEqual([2, 3])
    expect(warnings).toEqual(['refreshContent: there is no collection "job". Did you mean "jobs"?'])
  })

  fixtureTest('forwards its payload to the loader', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, defineLoader } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const probe = defineCollection({
  name: 'probe',
  loader: defineLoader({
    name: 'probe',
    load: (ctx) => ({
      records: [{
        id: 'x',
        data: { seen: JSON.stringify(ctx.refreshContext ?? null), forced: String(ctx.forced) },
        digest: JSON.stringify(ctx.refreshContext ?? null) + String(ctx.forced)
      }],
      fromCache: false
    })
  }),
  schema: z.object({ seen: z.string(), forced: z.string() })
})
export default defineConfig({ collections: { probe } })
`
    )
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    expect(await readFile(join(fixture.dir, '.contentmap/probe/x.js'), 'utf8')).toContain(
      'forced: "false"'
    )

    await builder.refreshContent({ loaders: ['probe'], context: { entryId: 42 } })
    const doc = await readFile(join(fixture.dir, '.contentmap/probe/x.js'), 'utf8')
    expect(doc).toContain('forced: "true"')
    expect(doc).toContain('entryId')
  })
})

describe('watch mode keeps up with the config', { timeout: 60_000 }, () => {
  fixtureTest('watches a directory a config reload introduced', async ({ fixture }) => {
    // A collection added while the dev server runs brings a directory nobody
    // was watching, so edits in it would never rebuild.
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const activity = record(builder)
    const handle = await builder.watch({ debounce: 20 })
    try {
      await fixture.write('notes/n1.md', '---\ntitle: Note\n---\nx')
      await fixture.write(
        'contentmap.config.ts',
        `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({ name: 'posts', directory: 'content', include: '**/*.md', schema: z.object({ title: z.string() }) })
const notes = defineCollection({ name: 'notes', directory: 'notes', include: '**/*.md', schema: z.object({ title: z.string() }) })
export default defineConfig({ collections: { posts, notes } })
`
      )

      await until(async () => {
        const index = await readFile(join(fixture.dir, '.contentmap/notes/index.js'), 'utf8')
        expect(index).toContain('"n1"')
      })
      // Also asynchronous, and settles slightly later than the file above: the
      // watcher's path set is refreshed by sync() after emit, so the index can
      // be on disk while `paths` is still the pre-reload list. Asserting it
      // synchronously passed on Linux and raced on Windows.
      await until(() => {
        expect(handle.paths.some(p => p.endsWith('notes'))).toBe(true)
      })

      // The new directory must now be live.
      //
      // Rewritten periodically rather than once up front. `watcher.add()`
      // returns before the OS watch is established — noticeably so on Windows,
      // where a file created inside that gap is never reported. The guarantee
      // is that edits to the new directory get picked up, not that the first
      // write after a reload wins the race. A directory that never became
      // watched still fails here, which is the regression worth catching.
      let n = 0
      const rewrite = periodically(2_000)
      await until(async () => {
        await rewrite(() =>
          writeFile(join(fixture.dir, 'notes/n2.md'), `---\ntitle: Note ${n++}\n---\nx`)
        )
        const index = await readFile(join(fixture.dir, '.contentmap/notes/index.js'), 'utf8')
        expect(index).toContain('"n2"')
      }, activity)
    } finally {
      await builder.close()
    }
  })

  fixtureTest('watches what a config that cannot be built imports', async ({ fixture }) => {
    // The new files were watched only once a reload had gone through, and
    // here the mistake that stops it is in them: mending it did nothing, and
    // neither did anything else but saving the config again.
    const schema = `{ '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } }`
    const configOf = (imports: string, transform: string): string =>
      `${imports}
const schema = ${schema}
export default { collections: {
  posts: { directory: 'content', include: '*.md', schema, transform: ${transform} },
  notes: { directory: 'notes', include: '*.md', schema, transform: async (doc, ctx) => ({ ...doc, posts: (await ctx.documents('posts')).length }) }
} }`
    await fixture.write('contentmap.config.mjs', configOf('', 'doc => doc'))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
    await fixture.write('notes/n.md', '---\ntitle: N\n---\nx')

    const watcher = Object.assign(new EventEmitter(), { add: () => {}, unwatch: () => {} })
    const builder = createBuilder({ root: fixture.dir })
    const said: string[] = []
    builder.on(event => void (event.type === 'log' && said.push(event.message)))
    const title = (): unknown => builder.documentsOf('posts')[0]?.['title']
    const save = async (file: string, text: string): Promise<void> => {
      watcher.emit('all', 'change', await fixture.write(file, text))
    }
    try {
      await builder.build()
      const handle = await builder.watch({ watcher: watcher as unknown as FSWatcher, debounce: 1 })

      // One that cannot be loaded.
      await fixture.write('upper.mjs', 'export const = 1')
      await save(
        'contentmap.config.mjs',
        configOf(
          "import { upper } from './upper.mjs'",
          'doc => ({ ...doc, title: upper(doc.title) })'
        )
      )
      await vi.waitFor(() => expect(said.join()).toContain('config reload failed'))
      expect(handle.classify(join(fixture.dir, 'upper.mjs'))).toBe('config')
      await save('upper.mjs', "export const upper = text => text + '!'")
      await vi.waitFor(() => expect(title()).toBe('A!'))

      // One that loads, and whose build stops at a cycle.
      await fixture.write('cycle.mjs', "export const more = (doc, ctx) => ctx.documents('notes')")
      await save('contentmap.config.mjs', configOf("import { more } from './cycle.mjs'", 'more'))
      await vi.waitFor(() => expect(said.join()).toContain('rebuild failed'))
      expect(handle.classify(join(fixture.dir, 'cycle.mjs'))).toBe('config')
      await save('cycle.mjs', "export const more = doc => ({ ...doc, title: 'mended' })")
      await vi.waitFor(() => expect(title()).toBe('mended'))
    } finally {
      await builder.close()
    }
  })

  fixtureTest('reloads for an import the config gained while watching', async ({ fixture }) => {
    // The watcher classified events against the config it started with, so a
    // file imported only after a reload was watched, but its edits were taken
    // for content and never reloaded the config.
    //
    // No zod here: a reload after a dependency edit goes through jiti, which
    // resolves packages from the fixture, and a temp directory has none.
    const schema = `{ '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } }`
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const activity = record(builder)
    await builder.watch({ debounce: 20 })
    try {
      await fixture.write('extra.ts', "export const label = 'first'\n")
      await fixture.write(
        'contentmap.config.ts',
        `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { label } from './extra.ts'
const posts = defineCollection({ name: 'posts', directory: 'content', include: '**/*.md', schema: ${schema}, transform: doc => ({ ...doc, label }) })
export default defineConfig({ collections: { posts } })
`
      )
      await until(async () => {
        expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain(
          'first'
        )
      }, activity)

      let n = 0
      const rewrite = periodically(2_000)
      await until(async () => {
        await rewrite(() =>
          writeFile(join(fixture.dir, 'extra.ts'), `export const label = 'second-${n++}'\n`)
        )
        expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain(
          'second-'
        )
      }, activity)
    } finally {
      await builder.close()
    }
  })

  fixtureTest('rebuilds when an asset outside the content changes', async ({ fixture }) => {
    // Only collection directories were watched, so an image kept beside them
    // (`../shared/logo.txt`) could be replaced and the page kept the old
    // fingerprint until something else happened to rebuild it.
    await fixture.write('shared/logo.txt', 'one')
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: async (doc, ctx) => ({ title: doc.title, logo: await ctx.asset('../shared/logo.txt') })
})
export default defineConfig({ collections: { posts } })
`
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const builder = createBuilder({ root: fixture.dir })
    const activity = record(builder)
    try {
      await builder.build()
      const first = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')

      const handle = await builder.watch({ debounce: 20 })
      expect(handle.paths.some(p => p.endsWith('logo.txt'))).toBe(true)

      let n = 0
      const touch = periodically(2_000)
      await until(async () => {
        await touch(() => writeFile(join(fixture.dir, 'shared/logo.txt'), `two ${n++}`))
        const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
        expect(doc).not.toBe(first)
      }, activity)
    } finally {
      await builder.close()
    }
  })

  fixtureTest('rebuilds when a file named by addWatchFile changes', async ({ fixture }) => {
    // The document itself never changes on disk, so nothing else would notice.
    await fixture.write('data/extra.txt', 'one')
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: (doc, ctx) => {
    const path = join(process.cwd(), 'data/extra.txt')
    ctx.addWatchFile(path)
    return { title: doc.title, extra: readFileSync(path, 'utf8').trim() }
  }
})
export default defineConfig({ collections: { posts } })
`
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const builder = createBuilder({ root: fixture.dir, concurrency: 1 })
    const activity = record(builder)
    const cwd = process.cwd()
    process.chdir(fixture.dir)
    try {
      await builder.build()
      expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toContain('"one"')

      const handle = await builder.watch({ debounce: 20 })
      expect(handle.paths.some(p => p.endsWith('extra.txt'))).toBe(true)

      // Rewritten periodically, like the other watch assertions.
      // `watcher.add()` returns before the OS watch is live, so a single write
      // immediately afterwards can go unseen — the recorder showed the initial
      // build and then nothing at all for thirty seconds on macOS. The
      // guarantee is that a change to a watched file rebuilds, not that the
      // first write after registering it wins the race. A file that was never
      // watched still fails here.
      const touch = periodically(2_000)
      await until(async () => {
        await touch(() => writeFile(join(fixture.dir, 'data/extra.txt'), 'two'))
        const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
        expect(doc).toContain('"two"')
      }, activity)
    } finally {
      process.chdir(cwd)
      await builder.close()
    }
  })

  fixtureTest('rebuilds a failed document when a file it named is mended', async ({ fixture }) => {
    // What a document declared was kept with the document, and one whose
    // transform throws is not kept: mending the file that broke it did
    // nothing until the document itself was saved again.
    await fixture.write('data/chart.json', '{ broken')
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: (doc, ctx) => {
    const path = join(dirname(ctx.sourcePath), '../data/chart.json')
    ctx.addWatchFile(path)
    return { title: doc.title, chart: JSON.parse(readFileSync(path, 'utf8')) }
  }
})
export default defineConfig({ collections: { posts } })
`
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    const builder = createBuilder({ root: fixture.dir, concurrency: 1 })
    const activity = record(builder)
    try {
      expect((await builder.build()).errors).toBe(1)
      const handle = await builder.watch({ debounce: 20 })
      expect(handle.paths.some(p => p.endsWith('chart.json'))).toBe(true)

      const touch = periodically(2_000)
      await until(async () => {
        await touch(() => writeFile(join(fixture.dir, 'data/chart.json'), '{ "bars": 3 }'))
        const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
        expect(doc).toContain('bars: 3')
      }, activity)
    } finally {
      await builder.close()
    }
  })

  fixtureTest('resolves a relative addWatchFile path against the document', async ({ fixture }) => {
    // meta.filePath is relative to the collection's directory. Resolving it
    // against the project root watched `posts/data.txt` for a document in
    // `content/posts/` — a file that does not exist — so editing the real
    // one never rebuilt anything.
    await fixture.write('content/posts/data.txt', 'one')
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content/posts', include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: (doc, ctx) => {
    ctx.addWatchFile('./data.txt')
    return { title: doc.title }
  }
})
export default defineConfig({ collections: { posts } })
`
    )
    await fixture.write('content/posts/a.md', '---\ntitle: A\n---\nx')

    const builder = createBuilder({ root: fixture.dir, concurrency: 1 })
    try {
      await builder.build()
      const handle = await builder.watch({ debounce: 20 })
      expect(handle.paths).toContain(join(fixture.dir, 'content/posts/data.txt'))
      expect(handle.paths).not.toContain(join(fixture.dir, 'posts/data.txt'))
    } finally {
      await builder.close()
    }
  })

  fixtureTest('a builder stays usable after close', async ({ fixture }) => {
    // close() aborts the signal loaders receive; a later build must not
    // inherit it.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const news = defineCollection({
  name: 'news',
  loader: http({
    url: 'https://x.invalid/n',
    select: p => p.items,
    id: r => r.slug,
    revalidate: 'always',
    fetch: async (_u, init) => {
      if (init?.signal?.aborted) throw new Error('signal was already aborted')
      return new Response(JSON.stringify({ items: [{ slug: 'a', title: 'One' }] }), { status: 200 })
    }
  }),
  schema: z.object({ slug: z.string(), title: z.string() })
})
export default defineConfig({ collections: { news } })
`
    )
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    await builder.watch({ debounce: 20 })
    await builder.close()

    const again = await builder.build()
    expect(again.errors).toBe(0)
    expect(again.documents).toBe(1)
  })
})

describe('watch and scan agree on hidden folders', { timeout: 60_000 }, () => {
  const collectionIn = (directory: string, include: string | string[], transform = ''): string =>
    `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: ${JSON.stringify(directory)}, include: ${JSON.stringify(include)},
  schema: z.object({ title: z.string() })${transform}
})
export default defineConfig({ collections: { posts } })
`

  /** Edit `file` until the document's module shows the edit. */
  const rebuildsOnEdit = async (
    fixture: { dir: string },
    builder: ReturnType<typeof createBuilder>,
    file: string,
    module: string
  ): Promise<void> => {
    const activity = record(builder)
    await builder.watch({ debounce: 20 })
    let n = 0
    const rewrite = periodically(2_000)
    await until(async () => {
      await rewrite(() => writeFile(join(fixture.dir, file), `---\ntitle: Edited ${n++}\n---\nx`))
      const doc = await readFile(join(fixture.dir, '.contentmap/posts', module), 'utf8')
      expect(doc).toContain('Edited')
    }, activity)
  }

  fixtureTest('rebuilds a collection whose directory is hidden', async ({ fixture }) => {
    // The dot rule ran over the whole path below the project root, so the
    // `.content` above the collection directory ignored every file in it:
    // it built, and no edit ever rebuilt it.
    await fixture.write('contentmap.config.ts', collectionIn('.content/posts', '**/*.md'))
    await fixture.write('.content/posts/a.md', '---\ntitle: A\n---\nx')
    const builder = createBuilder({ root: fixture.dir })
    try {
      expect((await builder.build()).documents).toBe(1)
      await rebuildsOnEdit(fixture, builder, '.content/posts/a.md', 'a.js')
    } finally {
      await builder.close()
    }
  })

  fixtureTest('rebuilds a file the include reaches in a hidden folder', async ({ fixture }) => {
    // `.drafts/*.md` names the folder, so the scan reads it; the watcher
    // skipped it as hidden.
    await fixture.write('contentmap.config.ts', collectionIn('content', ['*.md', '.drafts/*.md']))
    await fixture.write('content/.drafts/a.md', '---\ntitle: A\n---\nx')
    const builder = createBuilder({ root: fixture.dir })
    try {
      expect((await builder.build()).documents).toBe(1)
      await rebuildsOnEdit(fixture, builder, 'content/.drafts/a.md', '.drafts__a.js')
    } finally {
      await builder.close()
    }
  })

  fixtureTest('rebuilds when an asset in a hidden folder changes', async ({ fixture }) => {
    // The scan does not read `.images/`, so the watcher skips it; the page
    // still depends on the image there, so it has to be watched by name.
    await fixture.write(
      'contentmap.config.ts',
      collectionIn(
        'content',
        '**/*.md',
        `,\n  transform: async (doc, ctx) => ({ title: doc.title, logo: await ctx.asset('./.images/logo.txt') })`
      )
    )
    await fixture.write('content/.images/logo.txt', 'one')
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
    const builder = createBuilder({ root: fixture.dir })
    const activity = record(builder)
    try {
      await builder.build()
      const first = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
      await builder.watch({ debounce: 20 })
      let n = 0
      const touch = periodically(2_000)
      await until(async () => {
        await touch(() => writeFile(join(fixture.dir, 'content/.images/logo.txt'), `two ${n++}`))
        const doc = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
        expect(doc).not.toBe(first)
      }, activity)
    } finally {
      await builder.close()
    }
  })
})

describe('changes that arrive with a failure', () => {
  /** startWatch on a watcher the test drives, recording what it is asked to do. */
  const driven = async (
    fixture: Fixture,
    hooks: { rebuild?: () => Promise<unknown>; reload?: () => Promise<unknown> }
  ) => {
    await fixture.write('contentmap.config.ts', CONFIG)
    const config = await resolveConfig({ root: fixture.dir })
    const watcher = Object.assign(new EventEmitter(), { add: () => {}, unwatch: () => {} })
    const rebuilt: string[][] = []
    const warnings: string[] = []
    const done = {} as BuildResult
    const handle = await startWatch(
      config,
      {
        logger: { info: () => {}, debug: () => {}, warn: message => void warnings.push(message) },
        rebuild: async changed => {
          rebuilt.push([...changed].map(path => basename(path)).sort())
          await hooks.rebuild?.()
          return done
        },
        reload: async () => (await hooks.reload?.()) as BuildResult | undefined
      },
      { watcher: watcher as unknown as FSWatcher, debounce: 1 }
    )
    const change = (...files: string[]): void => {
      for (const file of files) watcher.emit('all', 'change', join(fixture.dir, file))
    }
    return { handle, rebuilt, warnings, change }
  }

  fixtureTest('are built with the next one when a rebuild throws', async ({ fixture }) => {
    let fail = true
    const { handle, rebuilt, warnings, change } = await driven(fixture, {
      rebuild: async () => {
        if (fail) throw new Error('Reference cycle')
      }
    })
    change('content/a.md')
    await until(() => expect(warnings).toEqual(['rebuild failed: Reference cycle']))
    fail = false
    change('content/b.md')
    // `a.md` too: it changed, and no build has read it since.
    await until(() => expect(rebuilt).toEqual([['a.md'], ['a.md', 'b.md']]))
    change('content/c.md')
    await until(() => expect(rebuilt.at(-1)).toEqual(['c.md']))
    await handle.close()
  })

  fixtureTest('are built when the config beside them cannot be loaded', async ({ fixture }) => {
    const { handle, rebuilt, change } = await driven(fixture, { reload: async () => undefined })
    change('contentmap.config.ts', 'content/a.md')
    await until(() => expect(rebuilt).toEqual([['a.md']]))
    await handle.close()
  })

  fixtureTest('are left to the reload when it succeeds', async ({ fixture }) => {
    const { handle, rebuilt, change } = await driven(fixture, { reload: async () => ({}) })
    change('contentmap.config.ts', 'content/a.md')
    await new Promise(r => setTimeout(r, 100))
    change('content/b.md')
    await until(() => expect(rebuilt).toEqual([['b.md']]))
    await handle.close()
  })
})

describe('a watch session that is still starting', () => {
  // How many sessions listen is counted on a watcher of ours: exact, and
  // without waiting to see that nothing happens.
  const setUp = async (fixture: Fixture) => {
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')
    const events = Object.assign(new EventEmitter(), { add: () => {}, unwatch: () => {} })
    const watcher = events as unknown as FSWatcher
    const builder = createBuilder({ root: fixture.dir })
    return { builder, watcher, listening: () => events.listenerCount('all') }
  }

  fixtureTest('is one session for two calls at once', async ({ fixture }) => {
    const { builder, watcher, listening } = await setUp(fixture)
    await builder.build()
    const [one, two] = await Promise.all([builder.watch({ watcher }), builder.watch({ watcher })])
    expect(two).toBe(one)
    expect(listening()).toBe(1)
    await builder.close()
    expect(listening()).toBe(0)
  })

  fixtureTest('is closed with the builder', async ({ fixture }) => {
    const { builder, watcher, listening } = await setUp(fixture)
    await builder.build()
    const starting = builder.watch({ watcher })
    const closing = builder.close()
    // Asked for after the close, so not what it closes.
    const next = builder.watch({ watcher })
    await Promise.all([starting, closing, next])
    expect(listening()).toBe(1)
    await builder.close()
    expect(listening()).toBe(0)
  })

  fixtureTest('ends when its signal is aborted', async ({ fixture }) => {
    const { builder, watcher, listening } = await setUp(fixture)
    const controller = new AbortController()
    const starting = builder.watch({ watcher, signal: controller.signal })
    controller.abort()
    await starting
    expect(listening()).toBe(0)
  })

  fixtureTest('can be asked for again after its handle was closed', async ({ fixture }) => {
    const { builder, watcher, listening } = await setUp(fixture)
    const first = await builder.watch({ watcher })
    await first.close()
    expect(await builder.watch({ watcher })).not.toBe(first)
    expect(listening()).toBe(1)
    await builder.close()
  })

  fixtureTest('can be asked for again after it failed', async ({ fixture }) => {
    const { builder, watcher, listening } = await setUp(fixture)
    await fixture.write('contentmap.config.ts', 'export default {}')
    await expect(builder.watch({ watcher })).rejects.toThrow('does not define any collections')
    await fixture.write('contentmap.config.ts', CONFIG)
    await builder.watch({ watcher })
    expect(listening()).toBe(1)
    await builder.close()
  })
})

describe('an error from a running watcher', () => {
  it('is a warning, once for each kind', () => {
    const watcher = new EventEmitter()
    const warnings: string[] = []
    const logger = { info: () => {}, debug: () => {}, warn: (m: string) => void warnings.push(m) }
    reportErrors(watcher as unknown as FSWatcher, logger)
    const error = (code: string, path: string) =>
      Object.assign(new Error(`${code}: watch '${path}'`), { code })
    // Without a listener, emitting this throws.
    watcher.emit('error', error('ENOSPC', '/a'))
    watcher.emit('error', error('ENOSPC', '/b'))
    watcher.emit('error', error('EACCES', '/c'))
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain("some changes may not be seen: ENOSPC: watch '/a'")
  })
})

describe('what the collection directories cover', () => {
  fixtureTest('follows each collection’s include into hidden folders', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
const schema = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } }
const posts = defineCollection({ name: 'posts', directory: '.content/posts', include: '**/*.md', schema })
const notes = defineCollection({ name: 'notes', directory: 'notes', include: ['*.md', '.drafts/*.md'], schema })
const docs = defineCollection({ name: 'docs', directory: 'docs', include: '.*/*.md', schema })
export default defineConfig({ collections: { posts, notes, docs } })
`
    )
    const config = await resolveConfig({ root: fixture.dir })
    const at = (path: string): boolean => coveredByCollections(join(fixture.dir, path), config)

    // Hidden above the collection directory: the scan starts below it.
    expect(at('.content/posts/a.md')).toBe(true)
    // Named by the include.
    expect(at('notes/.drafts/a.md')).toBe(true)
    expect(at('docs/.vitepress/a.md')).toBe(true)
    // Skipped by the scan, so not covered: watched by name if a build uses it.
    expect(at('notes/.cache/a.md')).toBe(false)
    expect(at('.content/posts/.hidden.md')).toBe(false)
    expect(at('.content/posts/..drafts/a.md')).toBe(false)
    expect(at('notes/node_modules/x/a.md')).toBe(false)
    expect(at('elsewhere/a.md')).toBe(false)
  })
})
