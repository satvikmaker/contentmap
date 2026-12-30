import { EventEmitter } from 'node:events'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer as createVite } from 'vite'
import { afterEach, beforeEach, describe, expect } from 'vitest'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { contentmapLoader } from '../src/index.ts'

/*
 * Astro's dev server is not started here. The loader is driven the way
 * Astro's content layer drives it — `load()` once per collection on every
 * sync, with a watcher only in dev — and the watcher is a stand-in shaped
 * like the one Astro hands loaders: Vite's chokidar instance behind a proxy
 * that tracks `on`/`off`, and drops every tracked listener on a full re-sync
 * (`createWatcherWrapper` in astro/dist/content/watcher.js).
 */

const SRC = pathToFileURL(join(import.meta.dirname, '../../contentmap/src/index.ts')).href

const config = (
  transform = ''
) => `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })${transform}
})
export default defineConfig({ collections: { posts }, onValidationError: 'skip' })
`

async function seed(fixture: Fixture) {
  await fixture.write('contentmap.config.ts', config())
  await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
}

class FakeWatcher extends EventEmitter {
  added: string[] = []
  add(paths: string | string[]) {
    this.added.push(...(Array.isArray(paths) ? paths : [paths]))
    return this
  }
  /** What Astro does before a full sync. */
  removeAllTrackedListeners() {
    this.removeAllListeners()
  }
}

/** A loader context for one collection, recording what reaches its store. */
function contextFor(collection: string, options: { watcher?: FakeWatcher; root?: string } = {}) {
  const store = new Map<string, Record<string, unknown>>()
  const logged: string[] = []
  return {
    store,
    logged,
    context: {
      collection,
      store: {
        clear: () => store.clear(),
        set: (entry: { id: string; data: Record<string, unknown> }) =>
          void store.set(entry.id, entry.data)
      },
      logger: {
        info: (message: string) => void logged.push(message),
        warn: (message: string) => void logged.push(message),
        error: (message: string) => void logged.push(message)
      },
      parseData: async ({ data }: { data: Record<string, unknown> }) => data,
      generateDigest: () => 'digest',
      ...(options.root ? { config: { root: pathToFileURL(`${options.root}/`) } } : {}),
      ...(options.watcher ? { watcher: options.watcher } : {})
    }
  }
}

async function until(check: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return true
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return false
}

describe('the project directory', () => {
  let cwd: string
  beforeEach(() => {
    cwd = process.cwd()
  })
  afterEach(() => process.chdir(cwd))

  fixtureTest("is Astro's root, not the current directory", async ({ fixture }) => {
    // `astro build --root site` runs with cwd elsewhere; contentmap looked for
    // its config in cwd.
    await seed(fixture)
    await fixture.write('elsewhere/.keep', '')
    process.chdir(join(fixture.dir, 'elsewhere'))
    const { context, store } = contextFor('posts', { root: fixture.dir })
    await contentmapLoader().load(context as never)
    expect([...store.keys()]).toEqual(['a'])
  })

  // Naming the config, or a directory, gave up Astro's root for the current
  // directory: `astro build --root site` failed on a file that is there.
  for (const options of [
    { config: 'settings/contentmap.config.ts' },
    { root: 'settings' },
    { root: './settings', config: 'contentmap.config.ts' }
  ]) {
    fixtureTest(`is where ${JSON.stringify(options)} starts from`, async ({ fixture }) => {
      await fixture.write('settings/contentmap.config.ts', config())
      await fixture.write('settings/content/a.md', '---\ntitle: A\n---\nbody')
      await fixture.write('elsewhere/.keep', '')
      process.chdir(join(fixture.dir, 'elsewhere'))
      const { context, store } = contextFor('posts', { root: fixture.dir })
      await contentmapLoader(options).load(context as never)
      expect([...store.keys()]).toEqual(['a'])
    })
  }
})

describe('dev', () => {
  fixtureTest('does not watch files on their way into place', async ({ fixture }) => {
    // With the watcher Astro really hands over, which is Vite's. Each generated
    // file is written under another name and renamed; on Deno the watcher threw
    // over the ones it was too late for, uncaught.
    await seed(fixture)
    const { watcher, close } = await createVite({
      root: fixture.dir,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false }
    })
    const seen: string[] = []
    watcher.on('all', (_, path) => void seen.push(path))
    const { context } = contextFor('posts', { watcher: watcher as never })
    try {
      await contentmapLoader({ root: fixture.dir }).load(context as never)
      // One that stays, since the watcher is too late for most real ones.
      const others = (): boolean => seen.some(path => path.endsWith('other.js'))
      for (let tries = 0; tries < 20 && !others(); tries++) {
        await fixture.write('.contentmap/posts/index.js.1.2.tmp', String(tries))
        await fixture.write('.contentmap/posts/other.js', String(tries))
        await until(others, 500)
      }
      expect(others()).toBe(true)
      expect(seen.filter(path => path.endsWith('.tmp'))).toEqual([])
    } finally {
      await close()
    }
  })

  fixtureTest(
    'a re-sync rebuilds rather than storing the first build again',
    async ({ fixture }) => {
      // Every load() reused the first build, so even a full re-sync — Astro
      // clearing the store and loading again — put back the old documents.
      await seed(fixture)
      const watcher = new FakeWatcher()
      const loader = contentmapLoader({ root: fixture.dir })
      const first = contextFor('posts', { watcher })
      await loader.load(first.context as never)
      expect([...first.store.keys()]).toEqual(['a'])

      await fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
      watcher.removeAllTrackedListeners()
      const second = contextFor('posts', { watcher })
      await loader.load(second.context as never)
      expect([...second.store.keys()].sort()).toEqual(['a', 'b'])
    }
  )

  fixtureTest(
    'a content change rebuilds and updates the store, with no re-sync',
    async ({ fixture }) => {
      await seed(fixture)
      const watcher = new FakeWatcher()
      const { context, store } = contextFor('posts', { watcher })
      await contentmapLoader({ root: fixture.dir }).load(context as never)
      expect(watcher.added).toContain(join(fixture.dir, 'content'))

      const path = await fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
      watcher.emit('add', path)
      expect(await until(() => store.has('b'))).toBe(true)

      await fixture.write('content/b.md', '---\ntitle: B, edited\n---\nbody')
      watcher.emit('change', path)
      expect(await until(() => store.get('b')?.['title'] === 'B, edited')).toBe(true)
    }
  )

  fixtureTest('a config change is picked up', async ({ fixture }) => {
    await seed(fixture)
    const watcher = new FakeWatcher()
    const { context, store } = contextFor('posts', { watcher })
    await contentmapLoader({ root: fixture.dir }).load(context as never)

    const path = await fixture.write(
      'contentmap.config.ts',
      config(',\n  transform: doc => ({ ...doc, shout: doc.title.toUpperCase() })')
    )
    watcher.emit('change', path)
    expect(await until(() => store.get('a')?.['shout'] === 'A')).toBe(true)
  })

  fixtureTest(
    'saves during a slow build make one more build, not one each',
    async ({ fixture }) => {
      // The build waits for this test rather than for a time. With a build of
      // 400 ms, a pause on a busy machine let the last save arrive after it.
      const gate = globalThis as { slowBuild?: (() => Promise<void>) | undefined }
      await fixture.write(
        'contentmap.config.ts',
        config(',\n  transform: async doc => { await globalThis.slowBuild?.(); return doc }')
      )
      const path = await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
      const watcher = new FakeWatcher()
      const loader = contentmapLoader({ root: fixture.dir })
      const { context, store } = contextFor('posts', { watcher })
      await loader.load(context as never)
      const builds = loader.buildCount

      let started = false
      let finish = (): void => {}
      const finished = new Promise<void>(resolve => (finish = resolve))
      gate.slowBuild = () => {
        started = true
        return finished
      }
      const save = async (title: string): Promise<void> => {
        await fixture.write('content/a.md', `---\ntitle: ${title}\n---\nbody`)
        watcher.emit('change', path)
      }
      try {
        // The first of these starts a build, and the rest arrive while it runs,
        // each long enough after the last to ask for a build of its own.
        await save('B')
        expect(await until(() => started)).toBe(true)
        for (const title of ['C', 'D']) {
          await save(title)
          await new Promise(resolve => setTimeout(resolve, 120))
        }
      } finally {
        finish()
        gate.slowBuild = undefined
      }
      expect(await until(() => store.get('a')?.['title'] === 'D')).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 600))
      expect(loader.buildCount - builds).toBe(2)
    }
  )

  fixtureTest(
    'a collection taken out of the config does not stop the others',
    async ({ fixture }) => {
      const two = (posts: boolean): string =>
        config().replace(
          'export default defineConfig({ collections: { posts }',
          "const notes = defineCollection({ name: 'notes', directory: 'notes', include: '*.md', schema: z.object({ title: z.string() }) })\n" +
            `export default defineConfig({ collections: { ${posts ? 'posts, ' : ''}notes }`
        )
      const path = await fixture.write('contentmap.config.ts', two(true))
      await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
      await fixture.write('notes/n.md', '---\ntitle: N\n---\nbody')
      const watcher = new FakeWatcher()
      const loader = contentmapLoader({ root: fixture.dir })
      const posts = contextFor('posts', { watcher })
      const notes = contextFor('notes', { watcher })
      // `posts` first, so its refresh is the one that fails first.
      await loader.load(posts.context as never)
      await loader.load(notes.context as never)

      await fixture.write('contentmap.config.ts', two(false))
      await fixture.write('notes/n.md', '---\ntitle: Changed\n---\nbody')
      watcher.emit('change', path)
      expect(await until(() => notes.store.get('n')?.['title'] === 'Changed')).toBe(true)
    }
  )

  fixtureTest(
    'ignores what it writes itself, and files that are not content',
    async ({ fixture }) => {
      // The output directory is inside the project Astro watches. Reacting to
      // it would rebuild on every build, forever.
      await seed(fixture)
      const watcher = new FakeWatcher()
      const loader = contentmapLoader({ root: fixture.dir })
      const { context } = contextFor('posts', { watcher })
      await loader.load(context as never)
      const builds = loader.buildCount

      watcher.emit('change', join(fixture.dir, '.contentmap/posts/index.js'))
      watcher.emit('change', join(fixture.dir, 'src/pages/index.astro'))
      await new Promise(resolve => setTimeout(resolve, 400))
      expect(loader.buildCount).toBe(builds)
    }
  )

  fixtureTest(
    'a file a transform watches rebuilds, as it does under contentmap dev',
    async ({ fixture }) => {
      // `ctx.addWatchFile()` names a file only the builder knows about. The
      // loader rebuilt on collection directories and the config alone, so
      // editing that file changed nothing in `astro dev`.
      const author = await fixture.write('data/author.json', '{"name":"Jane"}')
      await fixture.write(
        'contentmap.config.ts',
        config(`,
  transform: (doc, ctx) => {
    ctx.addWatchFile(${JSON.stringify(author)})
    return { ...doc, author: JSON.parse(readFileSync(${JSON.stringify(author)}, 'utf8')).name }
  }`).replace('import { z }', "import { readFileSync } from 'node:fs'\nimport { z }")
      )
      await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
      const watcher = new FakeWatcher()
      const { context, store } = contextFor('posts', { watcher })
      await contentmapLoader({ root: fixture.dir }).load(context as never)
      expect(store.get('a')?.['author']).toBe('Jane')
      // Watched even when it sits outside the directory Vite watches.
      expect(await until(() => watcher.added.includes(author))).toBe(true)

      await fixture.write('data/author.json', '{"name":"Bob"}')
      watcher.emit('change', author)
      expect(await until(() => store.get('a')?.['author'] === 'Bob')).toBe(true)
    }
  )

  fixtureTest(
    "ignores Astro's .astro and node_modules inside a collection directory",
    async ({ fixture }) => {
      // Astro rewrites .astro/data-store.json after every sync. With a
      // collection directory of '.', that write rebuilt, the rebuild updated the
      // store, and the store was written again: a loop. contentmap's own
      // watcher ignores dot directories and node_modules, and so does this.
      await fixture.write(
        'contentmap.config.ts',
        config().replace(
          "directory: 'content', include: '**/*.md'",
          "directory: '.', include: 'content/**/*.md'"
        )
      )
      await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
      const watcher = new FakeWatcher()
      const loader = contentmapLoader({ root: fixture.dir })
      const { context, store } = contextFor('posts', { watcher })
      await loader.load(context as never)
      const builds = loader.buildCount

      watcher.emit('change', join(fixture.dir, '.astro/data-store.json'))
      watcher.emit('change', join(fixture.dir, 'node_modules/.vite/deps/_metadata.json'))
      await new Promise(resolve => setTimeout(resolve, 400))
      expect(loader.buildCount).toBe(builds)

      // Content in it still rebuilds. Ids are relative to the directory.
      watcher.emit('add', await fixture.write('content/b.md', '---\ntitle: B\n---\nbody'))
      expect(await until(() => store.has('content/b'))).toBe(true)
    }
  )

  fixtureTest(
    'ignores what an afterBuild hook wrote into a collection directory',
    async ({ fixture }) => {
      // Only the builder knows which files its hooks wrote. The loader's copy
      // of the watch rule did not, so a hook writing into a collection
      // directory rebuilt from every build: 31 to 81 builds in 5 seconds under
      // astro dev, where contentmap dev built once.
      await fixture.write(
        'contentmap.config.ts',
        config().replace(
          "onValidationError: 'skip' })",
          "onValidationError: 'skip', afterBuild: async ctx => { await ctx.writeFile('content/built.json', String(Date.now())) } })"
        )
      )
      await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
      const watcher = new FakeWatcher()
      const loader = contentmapLoader({ root: fixture.dir })
      const { context, store } = contextFor('posts', { watcher })
      await loader.load(context as never)
      const builds = loader.buildCount

      watcher.emit('change', join(fixture.dir, 'content/built.json'))
      await new Promise(resolve => setTimeout(resolve, 400))
      expect(loader.buildCount).toBe(builds)

      // The collection directory still rebuilds on content.
      watcher.emit('add', await fixture.write('content/b.md', '---\ntitle: B\n---\nbody'))
      expect(await until(() => store.has('b'))).toBe(true)
    }
  )

  fixtureTest(
    'rebuilds in hidden folders the scan reads, as contentmap dev does',
    async ({ fixture }) => {
      // The scan reads a collection directory that is itself under a dot
      // folder, and a hidden folder its `include` names. contentmap's watcher
      // skips a dot folder only where the scan would; the loader skipped every
      // one below the project root, so these built and never rebuilt.
      await fixture.write(
        'contentmap.config.ts',
        config()
          .replace(
            "directory: 'content', include: '**/*.md'",
            "directory: '.content/posts', include: '**/*.md'"
          )
          .replace(
            'export default defineConfig({ collections: { posts }',
            "const drafts = defineCollection({ name: 'drafts', directory: 'content', include: '.drafts/*.md', schema: z.object({ title: z.string() }) })\n" +
              'export default defineConfig({ collections: { posts, drafts }'
          )
      )
      await fixture.write('.content/posts/a.md', '---\ntitle: A\n---\nbody')
      await fixture.write('content/.drafts/one.md', '---\ntitle: One\n---\nbody')
      const watcher = new FakeWatcher()
      const loader = contentmapLoader({ root: fixture.dir })
      const posts = contextFor('posts', { watcher })
      const drafts = contextFor('drafts', { watcher })
      await Promise.all([loader.load(posts.context as never), loader.load(drafts.context as never)])
      expect([...drafts.store.keys()]).toEqual(['.drafts/one'])

      watcher.emit('add', await fixture.write('.content/posts/b.md', '---\ntitle: B\n---\nbody'))
      expect(await until(() => posts.store.has('b'))).toBe(true)
      watcher.emit(
        'add',
        await fixture.write('content/.drafts/two.md', '---\ntitle: Two\n---\nbody')
      )
      expect(await until(() => drafts.store.has('.drafts/two'))).toBe(true)

      // A hidden folder the include does not name is still not content.
      const builds = loader.buildCount
      watcher.emit('change', await fixture.write('content/.obsidian/workspace.json', '{}'))
      await new Promise(resolve => setTimeout(resolve, 400))
      expect(loader.buildCount).toBe(builds)
    }
  )

  fixtureTest(
    'updates every Astro collection made from one of contentmap’s',
    async ({ fixture }) => {
      // `posts` and `titles` in src/content.config.ts, both of
      // `contentmapLoader({ collection: 'posts' })` with a schema each. The
      // second to load took the place of the first, which kept the content
      // `astro dev` had started with.
      await seed(fixture)
      const watcher = new FakeWatcher()
      const loader = () => contentmapLoader({ root: fixture.dir, collection: 'posts' })
      const posts = contextFor('posts', { watcher })
      const titles = contextFor('titles', { watcher })
      await loader().load(posts.context as never)
      await loader().load(titles.context as never)

      watcher.emit('add', await fixture.write('content/b.md', '---\ntitle: B\n---\nbody'))
      expect(await until(() => titles.store.has('b'))).toBe(true)
      expect(await until(() => posts.store.has('b'))).toBe(true)
    }
  )

  fixtureTest(
    'a document Astro’s schema rejects leaves the store as it was',
    async ({ fixture }) => {
      // The store was emptied first and filled one document at a time, up to
      // the one that `schema` in src/content.config.ts refused. One bad title
      // took the whole collection off the site until it was corrected.
      await seed(fixture)
      await fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
      const watcher = new FakeWatcher()
      const { context, store, logged } = contextFor('posts', { watcher })
      const parseData = async ({ data }: { data: Record<string, unknown> }) => {
        if (String(data['title']).length > 10) throw new Error('title: too long')
        return data
      }
      await contentmapLoader({ root: fixture.dir }).load({ ...context, parseData } as never)

      watcher.emit('change', await fixture.write('content/a.md', '---\ntitle: Far too long\n---\n'))
      expect(await until(() => logged.some(line => line.includes('title: too long')))).toBe(true)
      expect([...store].map(([id, data]) => [id, data['title']])).toEqual([
        ['a', 'A'],
        ['b', 'B']
      ])

      watcher.emit('change', await fixture.write('content/a.md', '---\ntitle: Short\n---\n'))
      expect(await until(() => store.get('a')?.['title'] === 'Short')).toBe(true)
    }
  )

  fixtureTest('removing the last document empties the collection', async ({ fixture }) => {
    await seed(fixture)
    const watcher = new FakeWatcher()
    const { context, store } = contextFor('posts', { watcher })
    await contentmapLoader({ root: fixture.dir }).load(context as never)
    await rm(join(fixture.dir, 'content/a.md'))
    watcher.emit('unlink', join(fixture.dir, 'content/a.md'))
    expect(await until(() => store.size === 0)).toBe(true)
  })

  fixtureTest('recovers when a remote collection fails to load at first', async ({ fixture }) => {
    // A CMS that is down as `astro dev` starts. The loader gave up with "no
    // collection named "news"", which there is, and before it listened for
    // anything: the collection stayed away until the server was restarted.
    await seed(fixture)
    const good = await fixture.read('contentmap.config.ts')
    const withNews = (load: string) =>
      good.replace(
        'export default defineConfig({ collections: { posts },',
        `const news = defineCollection({
  name: 'news', schema: z.object({ title: z.string() }),
  loader: { name: 'cms', load() { ${load} } }
})
export default defineConfig({ collections: { posts, news },`
      )
    await fixture.write('contentmap.config.ts', withNews(`throw new Error('the CMS is down')`))
    const watcher = new FakeWatcher()
    const { context, store, logged } = contextFor('news', { watcher })
    // What Astro kept from the last time.
    store.set('one', { title: 'Last time' })
    await contentmapLoader({ root: fixture.dir }).load(context as never)
    expect(logged.join('\n')).toContain('the CMS is down')
    expect(store.get('one')).toEqual({ title: 'Last time' })

    const back = `return { fromCache: false, records: [{ id: 'one', data: { title: 'Back' } }] }`
    watcher.emit('change', await fixture.write('contentmap.config.ts', withNews(back)))
    expect(await until(() => store.get('one')?.['title'] === 'Back')).toBe(true)
  })

  fixtureTest('loading again replaces its listener rather than adding one', async ({ fixture }) => {
    // A refresh that names this loader re-runs load() without Astro removing
    // the listeners first.
    await seed(fixture)
    const watcher = new FakeWatcher()
    const loader = contentmapLoader({ root: fixture.dir })
    await loader.load(contextFor('posts', { watcher }).context as never)
    await loader.load(contextFor('posts', { watcher }).context as never)
    expect(watcher.listenerCount('change')).toBe(1)
  })
})

describe('refreshContent()', () => {
  fixtureTest('fetches remote content again, and hands on its context', async ({ fixture }) => {
    // What an integration calls when a CMS says that something changed. The
    // loader answered with an ordinary build, and a remote collection inside
    // its `revalidate` window went on with the content it had.
    let requests = 0
    const server = createServer((_, response) => {
      requests++
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify([{ id: 'one', title: `Request ${requests}` }]))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}
import { writeFileSync } from 'node:fs'
import { z } from 'zod'
const loader = http({ url: 'http://127.0.0.1:${port}/', id: item => item.id, revalidate: { seconds: 3600 } })
const news = defineCollection({
  name: 'news',
  schema: z.object({ title: z.string() }),
  loader: {
    ...loader,
    load(ctx) {
      writeFileSync(${JSON.stringify(join(fixture.dir, 'context.json'))}, JSON.stringify(ctx.refreshContext ?? null))
      return loader.load(ctx)
    }
  }
})
export default defineConfig({ collections: { news } })
`
    )
    try {
      const watcher = new FakeWatcher()
      const loader = contentmapLoader({ root: fixture.dir })
      const { context, store } = contextFor('news', { watcher })
      const titles = () => [...store.values()].map(data => data['title'])
      await loader.load(context as never)
      // A sync Astro starts itself keeps to the window.
      await loader.load(context as never)
      expect(titles()).toEqual(['Request 1'])
      expect(JSON.parse(await fixture.read('context.json'))).toBe(null)

      await loader.load({ ...context, refreshContextData: { changed: 'one' } } as never)
      expect(titles()).toEqual(['Request 2'])
      expect(JSON.parse(await fixture.read('context.json'))).toEqual({ changed: 'one' })
    } finally {
      server.close()
    }
  })
})

describe('the digest', () => {
  // Astro's own, which hashes what `JSON.stringify` makes of a value.
  const generateDigest = (data: unknown) => (typeof data === 'string' ? data : JSON.stringify(data))

  fixtureTest('takes every value a document can hold', async ({ fixture }) => {
    // A `z.bigint()` failed the build with "Do not know how to serialize a
    // BigInt". A Map or a Set had the digest of an empty object, so the entry
    // kept its digest when the content of one changed.
    await fixture.write(
      'contentmap.config.ts',
      config(
        ',\n  transform: doc => ({ ...doc, views: 12n, tags: new Set(["x"]), by: new Map([["y", 1n]]) })'
      )
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
    const { context } = contextFor('posts')
    const digests: string[] = []
    const store = {
      clear() {},
      set: (entry: { digest: string }) => void digests.push(entry.digest)
    }
    const loader = contentmapLoader({ root: fixture.dir })
    await loader.load({ ...context, store, generateDigest } as never)
    expect(JSON.parse(digests[0]!)).toMatchObject({ views: '12', tags: ['x'], by: [['y', '1']] })
  })

  fixtureTest('is what it always was for plain values', async ({ fixture }) => {
    await seed(fixture)
    const { context } = contextFor('posts')
    const given: unknown[] = []
    const store = {
      clear() {},
      set: (entry: { digest: string; data: unknown }) => {
        given.push([entry.digest, generateDigest(entry.data)])
      }
    }
    const loader = contentmapLoader({ root: fixture.dir })
    await loader.load({ ...context, store, generateDigest } as never)
    const [[digest, before]] = given as [[string, string]]
    expect(digest).toBe(before)
  })
})

describe('production', () => {
  fixtureTest('a collection the config does not have fails the build', async ({ fixture }) => {
    await seed(fixture)
    const loading = contentmapLoader({ root: fixture.dir }).load(
      contextFor('post').context as never
    )
    await expect(loading).rejects.toThrow('no collection named "post". Known: posts')
  })

  fixtureTest('collections loaded together share one build', async ({ fixture }) => {
    await seed(fixture)
    const loader = contentmapLoader({ root: fixture.dir })
    await Promise.all([
      loader.load(contextFor('posts').context as never),
      loader.load(contextFor('posts').context as never)
    ])
    expect(loader.buildCount).toBe(1)
  })
})

// A misspelt key, kept with a warning under `onValidationError: 'skip'`.
// `contentmap build` prints the warning; the integration printed nothing.
const TYPO = '---\ntitel: Typo\n---\nbody'
// The misspelt key as the did-you-mean hint quotes it. Matching the key rather
// than the sentence keeps these tests about whether the warning is printed,
// not about the hint's wording, which core corrects separately.
const HINT = '"titel"'

describe('warnings', () => {
  fixtureTest('astro build prints them, once for several collections', async ({ fixture }) => {
    await seed(fixture)
    await fixture.write('content/typo.md', TYPO)
    const loader = contentmapLoader({ root: fixture.dir })
    const first = contextFor('posts')
    const second = contextFor('posts')
    await Promise.all([loader.load(first.context as never), loader.load(second.context as never)])
    const reports = [...first.logged, ...second.logged].filter(line => line.includes(HINT))
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('typo.md')
  })

  fixtureTest('astro dev prints them on a rebuild', async ({ fixture }) => {
    await seed(fixture)
    const watcher = new FakeWatcher()
    const { context, logged } = contextFor('posts', { watcher })
    await contentmapLoader({ root: fixture.dir }).load(context as never)
    watcher.emit('add', await fixture.write('content/typo.md', TYPO))
    expect(await until(() => logged.some(line => line.includes(HINT)))).toBe(true)
  })
})

describe("the builder's own warnings", () => {
  // A remote collection whose fetch fails and is allowed to: the build goes
  // on with no records and the builder warns. Port 9 is discard, so the
  // connection is refused at once.
  const DEGRADED = config()
    .replace('{ defineConfig, defineCollection }', '{ defineConfig, defineCollection, http }')
    .replace(
      'export default defineConfig({ collections: { posts }',
      "const feed = defineCollection({ name: 'feed', schema: z.object({ title: z.string() }), " +
        "loader: http({ url: 'http://127.0.0.1:9/feed.json', onError: 'empty' }) })\n" +
        'export default defineConfig({ collections: { posts, feed }'
    )
  const FAILED = 'feed: fetch failed'

  fixtureTest('reach the logger once, for collections sharing a build', async ({ fixture }) => {
    await seed(fixture)
    await fixture.write('contentmap.config.ts', DEGRADED)
    const loader = contentmapLoader({ root: fixture.dir })
    const first = contextFor('posts')
    const second = contextFor('feed')
    await Promise.all([loader.load(first.context as never), loader.load(second.context as never)])
    const reports = [...first.logged, ...second.logged].filter(line => line.includes(FAILED))
    expect(reports).toEqual([expect.stringMatching(/^contentmap: feed: fetch failed/)])
  })

  fixtureTest('still reach it after a config edit in dev', async ({ fixture }) => {
    // A config edit replaces the builder, since a builder keeps the config it
    // resolved. The replacement's warnings went nowhere.
    await seed(fixture)
    const watcher = new FakeWatcher()
    const { context, logged } = contextFor('posts', { watcher })
    await contentmapLoader({ root: fixture.dir }).load(context as never)
    watcher.emit('change', await fixture.write('contentmap.config.ts', DEGRADED))
    expect(await until(() => logged.some(line => line.includes(FAILED)))).toBe(true)
  })
})

/** `seed` with a draft in it, and the collection told which one it is. */
async function seedDraft(fixture: Fixture) {
  await seed(fixture)
  const config = await fixture.read('contentmap.config.ts')
  await fixture.write(
    'contentmap.config.ts',
    config.replace(
      'z.object({ title: z.string() })',
      'z.object({ title: z.string(), draft: z.boolean().default(false) }), draft: doc => doc.draft'
    )
  )
  await fixture.write('content/wip.md', '---\ntitle: Wip\ndraft: true\n---\nbody')
}

describe('drafts', () => {
  fixtureTest('are in the store under `astro dev` and not in a build', async ({ fixture }) => {
    await seedDraft(fixture)
    const loader = contentmapLoader({ root: fixture.dir })
    const dev = contextFor('posts', { watcher: new FakeWatcher() })
    await loader.load(dev.context as never)
    expect([...dev.store.keys()]).toEqual(['a', 'wip'])

    // In the same process, so the dev session is there to be reused.
    const build = contextFor('posts')
    await loader.load(build.context as never)
    expect([...build.store.keys()]).toEqual(['a'])
  })

  fixtureTest('are in a build that asks for them', async ({ fixture }) => {
    await seedDraft(fixture)
    const build = contextFor('posts')
    await contentmapLoader({ root: fixture.dir, drafts: true }).load(build.context as never)
    expect([...build.store.keys()]).toEqual(['a', 'wip'])
  })
})
