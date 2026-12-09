import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { readFile, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { contentmap as vitePlugin } from '../../vite/src/index.ts'
import { withContentmap } from '../../next/src/index.ts'
import { contentmapModule } from '../../nuxt/src/index.ts'
import { ContentmapWebpackPlugin } from '../../webpack/src/index.ts'
import { contentmapLoader } from '../../astro/src/index.ts'
import { createBuilder } from '../src/builder.ts'
import { BuildFailedError } from '../src/integration.ts'
import { fixtureTest } from './helpers.ts'

const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

const CONFIG = `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { posts } })
`

async function seed(fixture: { write: (p: string, c: string) => Promise<string> }) {
  await fixture.write('contentmap.config.ts', CONFIG)
  await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
  await fixture.write('content/b.md', '---\ntitle: B\n---\nbody')
}

/** Read every generated file, so two builds can be compared byte for byte. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (path: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      // The cache is build state, not output.
      if (entry.name === '.cache') continue
      const child = join(path, entry.name)
      const key = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(child, key)
      else out[key] = await readFile(child, 'utf8')
    }
  }
  await walk(dir, '')
  return out
}

// ── the M8 gate ──────────────────────────────────────────────────────────────
describe('adapters are convenience, never a requirement', () => {
  fixtureTest('the vite plugin produces exactly what the CLI does', async ({ fixture }) => {
    // If a plugin can change the output, the CLI is no longer the product and
    // the next bundler that drops plugin support takes the tool with it —
    // which is precisely what happened to contentlayer when Turbopack landed.
    await seed(fixture)
    await createBuilder({ root: fixture.dir }).build()
    const viaCli = await snapshot(join(fixture.dir, '.contentmap'))

    await rm(join(fixture.dir, '.contentmap'), { recursive: true, force: true })

    const plugin = vitePlugin()
    await plugin.config?.({ root: fixture.dir })
    await plugin.configResolved?.({ root: fixture.dir, command: 'build' })
    const viaPlugin = await snapshot(join(fixture.dir, '.contentmap'))

    expect(Object.keys(viaPlugin).sort()).toEqual(Object.keys(viaCli).sort())
    for (const [file, content] of Object.entries(viaCli)) {
      expect(viaPlugin[file], file).toBe(content)
    }
  })
})

describe('vite plugin', () => {
  fixtureTest('resolves the generated module even when disabled', async ({ fixture }) => {
    // Hooks are called in Vite's real order: `config` comes first, which is why
    // the alias has to be resolved there. Calling them the other way round hid
    // an alias of `undefined` that a real build rejects outright.
    await seed(fixture)
    const plugin = vitePlugin({ isEnabled: () => false })
    const config = (await plugin.config?.({ root: fixture.dir })) as {
      resolve: { alias: Record<string, string> }
    }
    await plugin.configResolved?.({ root: fixture.dir, command: 'build' })

    expect(config.resolve.alias['contentmap/generated']).toContain('.contentmap')
    // A disabled instance still resolves imports, but writes nothing.
    await expect(readdir(join(fixture.dir, '.contentmap'))).rejects.toThrow()
  })

  fixtureTest('patches server.fs.allow instead of replacing it', async ({ fixture }) => {
    // SvelteKit sets its own allow list; overwriting it makes the dev server
    // return 403 for its own files.
    await seed(fixture)
    const viteConfig = {
      root: fixture.dir,
      command: 'build' as const,
      server: { fs: { allow: ['/existing'] } }
    }
    const plugin = vitePlugin()
    await plugin.config?.({ root: fixture.dir })
    await plugin.configResolved?.(viteConfig)
    expect(viteConfig.server.fs.allow).toContain('/existing')
    expect(viteConfig.server.fs.allow.some(p => p.includes('.contentmap'))).toBe(true)
  })

  fixtureTest('builds once across several environments', async ({ fixture }) => {
    // Vite 6 runs one plugin instance per environment, and SvelteKit evaluates
    // the whole config twice.
    await seed(fixture)
    const plugin = vitePlugin()
    await plugin.config?.({ root: fixture.dir })
    const cfg = { root: fixture.dir, command: 'build' as const }
    await Promise.all([
      plugin.configResolved?.(cfg),
      plugin.configResolved?.(cfg),
      plugin.configResolved?.(cfg)
    ])
    const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(index).toContain('"a"')
  })
})

/**
 * A Vite dev server, recording what the plugin does to it.
 *
 * Modelled on how Vite actually behaves, because the fake this replaces was
 * not: its getModuleById answered any id at all with a module, and it had no
 * SSR channel. It passed while the plugin invalidated one module out of many
 * and never told the SSR runner anything (#2), because it was built from the
 * plugin's assumptions rather than from Vite.
 *
 * So here each graph is keyed by file and holds only what was really loaded —
 * the barrel, a collection index, a document, and an application file that
 * has nothing to do with content. The SSR environment has a runner and a
 * channel of its own.
 *
 * Every client-facing channel ends at one browser websocket, and that is
 * where reloads are counted, because it is what the browser actually hears.
 * The three shapes are Vite's own: 5 has no environments and a `server.hot`
 * broadcaster over `ws`; 6 has environments, and a `server.hot` that is a
 * separate object whose `send` is the websocket's; from 7, `server.hot` is
 * the client environment's channel itself. Counting calls per object instead
 * passed a fix that reloaded the browser twice on Vite 6.
 */
function fakeServer(options: { chokidarLike?: boolean; root?: string; vite?: 5 | 6 | 7 } = {}) {
  const invalidated: string[] = []
  const sent: { channel: string; type: string }[] = []
  // A watcher that delivers what it is told to. The previous one swallowed
  // every subscription, so no test using it ever saw a rebuild: the old
  // invalidation test passed on the replayed first build alone, and the edit
  // it made never reached the plugin.
  const events = new EventEmitter()
  const watcher =
    options.chokidarLike === false
      ? ({} as Record<string, unknown>)
      : {
          on: (event: string, listener: (...args: unknown[]) => void) => {
            events.on(event, listener)
            return watcher
          },
          off: (event: string, listener: (...args: unknown[]) => void) => {
            events.off(event, listener)
            return watcher
          },
          add: () => watcher,
          unwatch: () => watcher,
          close: async () => {}
        }
  /** What Vite's chokidar would report for an edit on disk. */
  const touch = (path: string): void => {
    events.emit('all', 'add', path)
  }

  // Vite spells ids with forward slashes on every platform.
  const root = (options.root ?? '/project').replace(/\\/g, '/')
  const files = {
    barrel: `${root}/.contentmap/index.js`,
    collection: `${root}/.contentmap/posts/index.js`,
    document: `${root}/.contentmap/posts/a.js`,
    app: `${root}/src/app.ts`
  }
  const label = (file: string): string =>
    Object.entries(files).find(([, path]) => path === file)?.[0] ?? file

  // Real graphs answer getModuleById only for what was loaded — for a real
  // file the id is the path — rather than for any id at all.
  const modules = () => {
    const byFile = new Map(Object.values(files).map(file => [file, { file }]))
    return {
      fileToModulesMap: new Map([...byFile].map(([file, mod]) => [file, new Set([mod])])),
      getModuleById: (id: string) => byFile.get(id)
    }
  }
  const graph = (env: string) => ({
    ...modules(),
    invalidateModule: (mod: { file: string }) => invalidated.push(`${env}:graph:${label(mod.file)}`)
  })
  const channel = (name: string) => ({
    send: (payload: { type: string }) => sent.push({ channel: name, type: payload.type })
  })

  // The browser's websocket: everything recorded as 'client' reached it.
  const ws = channel('client')
  const forward = () => ({ send: (payload: { type: string }) => ws.send(payload) })
  const vite = options.vite ?? 7
  const clientHot = forward()
  const server: Record<string, unknown> = {
    watcher,
    config: { logger: { info: () => {} } },
    ws,
    // 5: a broadcaster over ws. 6: a distinct wrapper whose send is ws.send.
    // 7+: the client environment's channel, the same object.
    hot: vite === 5 ? forward() : vite === 6 ? { send: ws.send } : clientHot
  }
  if (vite === 5) {
    server['moduleGraph'] = graph('vite5')
  } else {
    server['environments'] = {
      client: { moduleGraph: graph('client'), hot: clientHot },
      ssr: {
        moduleGraph: graph('ssr'),
        hot: channel('ssr'),
        runner: {
          evaluatedModules: {
            ...modules(),
            invalidateModule: (mod: { file: string }) =>
              invalidated.push(`ssr:runner:${label(mod.file)}`)
          }
        }
      }
    }
  }
  return { invalidated, sent, server, touch }
}

describe('vite dev server', () => {
  fixtureTest('reuses Vite’s watcher rather than starting a second one', async ({ fixture }) => {
    // Two watchers means double the handles and two events per edit, which is
    // how a debounce that looks correct still rebuilds twice.
    await seed(fixture)
    const plugin = vitePlugin({ root: fixture.dir })
    await plugin.config?.({ root: fixture.dir })
    await plugin.configResolved?.({ root: fixture.dir, command: 'serve' })
    await plugin.buildStart?.()
    const { server } = fakeServer()

    await plugin.configureServer?.(server as never)
    try {
      // It adopted the host's watcher, so it called methods on it.
      expect((server.watcher as { on: unknown }).on).toBeTypeOf('function')
    } finally {
      await plugin.buildEnd?.()
    }
  })

  fixtureTest('falls back to its own watcher on a non-chokidar host', async ({ fixture }) => {
    // A Vite-compatible host need not ship chokidar. Handing our watcher an
    // object without `on` would throw rather than degrade.
    await seed(fixture)
    const plugin = vitePlugin({ root: fixture.dir })
    await plugin.config?.({ root: fixture.dir })
    await plugin.configResolved?.({ root: fixture.dir, command: 'serve' })
    await plugin.buildStart?.()
    const { server } = fakeServer({ chokidarLike: false })

    await expect(plugin.configureServer?.(server as never)).resolves.not.toThrow()
    await plugin.buildEnd?.()
  })

  /** Start the plugin against a fake server and make one live content edit. */
  async function editUnder(
    fixture: { dir: string; write: (p: string, c: string) => Promise<string> },
    fake: ReturnType<typeof fakeServer>,
    settled: () => void
  ): Promise<void> {
    const plugin = vitePlugin({ root: fixture.dir })
    await plugin.config?.({ root: fixture.dir })
    await plugin.configResolved?.({ root: fixture.dir, command: 'serve' })
    await plugin.buildStart?.()
    await plugin.configureServer?.(fake.server as never)
    try {
      const path = await fixture.write('content/c.md', '---\ntitle: C\n---\nbody')
      fake.touch(path)
      // Inside the test's own timeout, so a failure names the expectation
      // that did not hold rather than reporting a bare timeout.
      await vi.waitFor(settled, { timeout: 15_000, interval: 25 })
    } finally {
      await plugin.buildEnd?.()
    }
  }

  fixtureTest('invalidates every generated module, in every environment', async ({ fixture }) => {
    // contentmap writes one module per document and load()/loadAll() import
    // them. Invalidating the barrel alone left every document cached, so SSR
    // served the previous content with no error anywhere (#2).
    await seed(fixture)
    const fake = fakeServer({ root: fixture.dir })
    await editUnder(fixture, fake, () => {
      for (const where of ['client:graph', 'ssr:graph', 'ssr:runner']) {
        expect(fake.invalidated).toContain(`${where}:barrel`)
        expect(fake.invalidated).toContain(`${where}:collection`)
        expect(fake.invalidated).toContain(`${where}:document`)
      }
    })
    // ...and nothing that is not content.
    expect(fake.invalidated.some(entry => entry.endsWith(':app'))).toBe(false)
  })

  for (const vite of [6, 7] as const) {
    fixtureTest(
      `tells the SSR runner, and the browser once (Vite ${vite})`,
      async ({ fixture }) => {
        // A module runner re-executes on a reload sent down its own environment's
        // channel. Sending it on server.hot — the client's — left SSR running the
        // old content until something else happened to clear it.
        await seed(fixture)
        const fake = fakeServer({ root: fixture.dir, vite })
        await editUnder(fixture, fake, () => {
          expect(fake.sent).toContainEqual({ channel: 'ssr', type: 'full-reload' })
          expect(fake.sent).toContainEqual({ channel: 'client', type: 'full-reload' })
        })
        // One reload per rebuild on each side. On Vite 6 server.hot is a
        // different object over the same websocket, so a fix that also sent on
        // it reloaded the browser twice for every edit.
        const count = (name: string) => fake.sent.filter(s => s.channel === name).length
        expect(count('client')).toBe(count('ssr'))
      }
    )
  }

  fixtureTest('does nothing for the replayed first build', async ({ fixture }) => {
    // configureServer subscribes after the first build and is handed it again.
    // Nothing has been loaded yet, and the environments' channels may not be
    // listening, so there is nothing to invalidate and no one to tell.
    await seed(fixture)
    const fake = fakeServer({ root: fixture.dir })
    const plugin = vitePlugin({ root: fixture.dir })
    await plugin.config?.({ root: fixture.dir })
    await plugin.configResolved?.({ root: fixture.dir, command: 'serve' })
    await plugin.buildStart?.()
    await plugin.configureServer?.(fake.server as never)
    await plugin.buildEnd?.()
    expect(fake.invalidated).toEqual([])
    expect(fake.sent).toEqual([])
  })

  fixtureTest('reports a config edit that failed to load', async ({ fixture }) => {
    // The builder keeps the last good config and says so, as a warning. Only
    // build:end was read here, so the warning went nowhere: the config was
    // saved, nothing changed, and nothing said why.
    await seed(fixture)
    const warnings: string[] = []
    const fake = fakeServer({ root: fixture.dir })
    const plugin = vitePlugin({ root: fixture.dir })
    await plugin.config?.({ root: fixture.dir })
    await plugin.configResolved?.({
      root: fixture.dir,
      command: 'serve',
      logger: { info() {}, warn: message => warnings.push(message) }
    })
    await plugin.buildStart?.()
    await plugin.configureServer?.(fake.server as never)
    try {
      const path = await fixture.write(
        'contentmap.config.ts',
        "import broken from './does-not-exist.ts'\nexport default broken\n"
      )
      fake.touch(path)
      await vi.waitFor(
        () =>
          expect(warnings.join('\n')).toContain('config reload failed, keeping the previous one'),
        { timeout: 15_000, interval: 25 }
      )
    } finally {
      await plugin.buildEnd?.()
    }
  })

  fixtureTest(
    'still works on Vite 5, which has one graph and no environments',
    async ({ fixture }) => {
      await seed(fixture)
      const fake = fakeServer({ root: fixture.dir, vite: 5 })
      await editUnder(fixture, fake, () => {
        expect(fake.invalidated).toContain('vite5:graph:document')
        expect(fake.sent).toContainEqual({ channel: 'client', type: 'full-reload' })
      })
      expect(fake.invalidated.some(entry => entry.endsWith(':app'))).toBe(false)
      // Once per rebuild: the barrel is invalidated exactly once in each.
      const rebuilds = fake.invalidated.filter(entry => entry === 'vite5:graph:barrel').length
      expect(fake.sent.filter(s => s.channel === 'client')).toHaveLength(rebuilds)
    }
  )
})

describe('next adapter', () => {
  fixtureTest('awaits to a plain config, once generation is on disk', async ({ fixture }) => {
    await seed(fixture)
    const config = withContentmap({ reactStrictMode: true }, { root: fixture.dir, watch: false })

    // `then` is an ordinary property, so a plugin that copies the config
    // (`withMDX(withContentmap(config))`) copies it too. Serialised, it is
    // still the config alone.
    expect(Object.keys(config)).toEqual(['reactStrictMode', 'then'])
    expect(JSON.parse(JSON.stringify(config))).toEqual({ reactStrictMode: true })

    // Awaiting blocks until generation is on disk, which is how Next avoids
    // compiling against output that does not exist yet.
    const awaited = await config
    expect(awaited).toEqual({ reactStrictMode: true })
    const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(index).toContain('"a"')
  })

  fixtureTest('does not touch the bundler configuration', async ({ fixture }) => {
    // Turbopack hard-fails on a `webpack` key, and supports no plugins at all.
    await seed(fixture)
    const config = withContentmap({}, { root: fixture.dir, watch: false })
    await config
    expect('webpack' in config).toBe(false)
    expect('turbopack' in config).toBe(false)
  })

  fixtureTest('builds nothing under `next start`', async ({ fixture }) => {
    await seed(fixture)
    const argv = process.argv
    process.argv = [argv[0]!, argv[1]!, 'start']
    try {
      await withContentmap({}, { root: fixture.dir, watch: false })
      await expect(readdir(join(fixture.dir, '.contentmap'))).rejects.toThrow()
    } finally {
      process.argv = argv
    }
  })
})

describe('nuxt module', () => {
  const makeNuxt = (root: string, prepare = false) => ({
    options: {
      rootDir: root,
      alias: {} as Record<string, string>,
      _prepare: prepare,
      nitro: {} as Record<string, unknown>,
      typescript: {} as Record<string, unknown>
    },
    hooks: [] as string[],
    hook(name: string) {
      this.hooks.push(name)
    }
  })

  fixtureTest('registers the alias and BOTH tsconfig paths', async ({ fixture }) => {
    // Nitro type-checks separately; registering only the app tsconfig leaves
    // server routes unable to resolve the generated module.
    await seed(fixture)
    const nuxt = makeNuxt(fixture.dir)
    await contentmapModule({ watch: false }).setup({}, nuxt as never)

    expect(nuxt.options.alias['contentmap/generated']).toContain('.contentmap')
    const app = nuxt.options.typescript as never as {
      tsConfig: { compilerOptions: { paths: Record<string, string[]> } }
    }
    const nitro = nuxt.options.nitro as never as {
      typescript: { tsConfig: { compilerOptions: { paths: Record<string, string[]> } } }
    }
    expect(app.tsConfig.compilerOptions.paths['contentmap/generated']).toBeDefined()
    expect(nitro.typescript.tsConfig.compilerOptions.paths['contentmap/generated']).toBeDefined()
  })

  it('has a callable default export, which is the only thing Nuxt accepts', async () => {
    // `modules: ['@contentmap/nuxt']` makes Nuxt import the default export and
    // invoke it. When that export was the factory, Nuxt called it, took the
    // module object it returned and threw it away — setup never ran, nothing
    // was built, and the build died on an unresolvable import that named
    // nothing relevant. Exporting the object instead is rejected outright with
    // "is not a function". Every other test in this block calls `.setup()` by
    // hand and so cannot see any of it.
    const mod = (await import('../../nuxt/src/index.ts')).default

    expect(typeof mod).toBe('function')
    expect(mod.getMeta()).toMatchObject({ name: 'contentmap', configKey: 'contentmap' })
  })

  fixtureTest('is callable the way Nuxt calls it, positionally', async ({ fixture }) => {
    await seed(fixture)
    const mod = (await import('../../nuxt/src/index.ts')).default
    const nuxt = makeNuxt(fixture.dir)

    await mod({ watch: false }, nuxt as never)

    expect(nuxt.options.alias['contentmap/generated']).toContain('.contentmap')
  })

  fixtureTest('reads options from the `contentmap` config key', async ({ fixture }) => {
    // Nuxt only merges the config key inside defineNuxtModule's own wrapper,
    // and depending on @nuxt/kit for that would put a framework in the tree of
    // a package whose argument is not needing one.
    await seed(fixture)
    const mod = (await import('../../nuxt/src/index.ts')).default
    const nuxt = makeNuxt(fixture.dir)
    nuxt.options['contentmap'] = { watch: false }

    await mod(undefined, nuxt as never)

    expect(nuxt.hooks).not.toContain('close')
  })

  fixtureTest('does not start a watcher during `nuxt prepare`', async ({ fixture }) => {
    // prepare exists to emit types without building; a watcher leaves it hanging.
    await seed(fixture)
    const nuxt = makeNuxt(fixture.dir, true)
    await contentmapModule().setup({}, nuxt as never)
    expect(nuxt.hooks).not.toContain('close')
    const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(index).toContain('"a"')
  })
})

describe('webpack plugin', () => {
  /** Drives the plugin the way webpack does: tap, then run the tapped hook. */
  const runBeforeCompile = async (
    plugin: ContentmapWebpackPlugin,
    compiler: { options: { mode: string; resolve: { alias?: Record<string, string> } } }
  ): Promise<void> => {
    const taps: (() => Promise<void>)[] = []
    plugin.apply({
      ...compiler,
      hooks: {
        beforeCompile: { tapPromise: (_n: string, fn: () => Promise<void>) => taps.push(fn) }
      }
    } as never)
    for (const tap of taps) await tap()
  }

  fixtureTest('registers the generated alias, as the other adapters do', async ({ fixture }) => {
    // webpack does not read tsconfig paths, so without this every project
    // repeats the same resolve.alias by hand — and `contentmap/generated`
    // looks enough like a real package subpath that the failure is "Module not
    // found", which points at nothing.
    await seed(fixture)
    const compiler = {
      options: { mode: 'production', resolve: {} as { alias?: Record<string, string> } }
    }

    await runBeforeCompile(new ContentmapWebpackPlugin({ root: fixture.dir }), compiler)

    expect(compiler.options.resolve.alias?.['contentmap/generated']).toBe(
      join(fixture.dir, '.contentmap')
    )
  })

  fixtureTest('points the alias at output.dir when the config moves it', async ({ fixture }) => {
    // Recomputing the default instead of asking the resolver produced an alias
    // to a directory that was never written, and webpack reported it as
    // "Module not found" against a specifier that names nothing.
    await fixture.write(
      'contentmap.config.ts',
      CONFIG.replace(
        'export default defineConfig({ collections: { posts } })',
        "export default defineConfig({ collections: { posts }, output: { dir: 'generated' } })"
      )
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
    const compiler = {
      options: { mode: 'production', resolve: {} as { alias?: Record<string, string> } }
    }

    await runBeforeCompile(new ContentmapWebpackPlugin({ root: fixture.dir }), compiler)

    expect(compiler.options.resolve.alias?.['contentmap/generated']).toBe(
      join(fixture.dir, 'generated')
    )
  })

  fixtureTest('never overwrites an alias the project set itself', async ({ fixture }) => {
    await seed(fixture)
    const compiler = {
      options: {
        mode: 'production',
        resolve: { alias: { 'contentmap/generated': '/somewhere/else' } }
      }
    }

    await runBeforeCompile(new ContentmapWebpackPlugin({ root: fixture.dir }), compiler)

    expect(compiler.options.resolve.alias['contentmap/generated']).toBe('/somewhere/else')
  })

  fixtureTest('builds once across the node, edge and client compilers', async ({ fixture }) => {
    await seed(fixture)
    let calls = 0
    const compiler = () => ({
      options: { mode: 'production' },
      hooks: {
        beforeCompile: {
          tapPromise: (_n: string, fn: () => Promise<void>) => {
            hooks.push(fn)
          }
        }
      }
    })
    const hooks: (() => Promise<void>)[] = []
    const plugin = new ContentmapWebpackPlugin({ root: fixture.dir, watch: false })
    for (let i = 0; i < 3; i++) plugin.apply(compiler() as never)

    const builder = createBuilder({ root: fixture.dir })
    builder.on(e => {
      if (e.type === 'build:start') calls++
    })
    await Promise.all(hooks.map(fn => fn()))

    const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(index).toContain('"a"')
    // Three compilers, one build. contentlayer's hook fires three times.
    expect(hooks).toHaveLength(3)
  })
})

// ── the CLI's verdict, from every integration ────────────────────────────────
describe('every integration fails where the CLI fails, and runs afterBuild alike', () => {
  const HOOKED = CONFIG.replace(
    'export default defineConfig({ collections: { posts } })',
    'export default defineConfig({ collections: { posts }, afterBuild: ctx => ' +
      "ctx.writeFile('public/titles.json', JSON.stringify(ctx.documents(posts).map(p => p.title))) })"
  )

  // A remote collection whose fetch fails and is allowed to: the build carries
  // on with no records, and warns. Port 9 is discard, so the connection is
  // refused at once rather than timing out.
  const DEGRADED = CONFIG.replace(
    'import { defineConfig, defineCollection } from',
    'import { defineConfig, defineCollection, http } from'
  ).replace(
    'export default defineConfig({ collections: { posts } })',
    "const feed = defineCollection({ name: 'feed', schema: z.object({ title: z.string() }), " +
      "loader: http({ url: 'http://127.0.0.1:9/feed.json', onError: 'empty' }) })\n" +
      'export default defineConfig({ collections: { posts, feed } })'
  )

  type Drive = (dir: string, dev: boolean, log: (text: string) => void) => Promise<unknown>

  /** Each adapter, driven the way its host drives it: a production build, or dev. */
  const drivers: Record<string, Drive> = {
    vite: async (dir, dev, log) => {
      const plugin = vitePlugin({ root: dir })
      await plugin.config?.({ root: dir })
      try {
        await plugin.configResolved?.({
          root: dir,
          command: dev ? 'serve' : 'build',
          logger: { info() {}, warn: log, error: log }
        })
      } finally {
        await plugin.buildEnd?.()
      }
    },
    next: async (dir, dev) => {
      const env = process.env['NODE_ENV']
      if (dev) process.env['NODE_ENV'] = 'development'
      try {
        await withContentmap({}, { root: dir, watch: false, logging: false })
      } finally {
        process.env['NODE_ENV'] = env
      }
    },
    nuxt: async (dir, dev) => {
      const nuxt = {
        options: { rootDir: dir, alias: {}, dev, nitro: {}, typescript: {} },
        hook() {}
      }
      await contentmapModule({ watch: false }).setup({}, nuxt as never)
    },
    webpack: async (dir, dev) => {
      const taps: (() => Promise<void>)[] = []
      new ContentmapWebpackPlugin({ root: dir, watch: false }).apply({
        // Dev is webpack watching: `compiler.watch()` sets watchMode.
        watchMode: dev,
        options: { mode: dev ? 'development' : 'production', resolve: {} },
        hooks: {
          beforeCompile: { tapPromise: (_n: string, fn: () => Promise<void>) => taps.push(fn) }
        }
      } as never)
      for (const tap of taps) await tap()
    },
    astro: async (dir, dev, log) => {
      await contentmapLoader({ root: dir, collection: 'posts' }).load({
        collection: 'posts',
        store: { clear() {}, set() {} },
        logger: { info() {}, warn: log, error: log },
        parseData: async ({ data }) => data,
        generateDigest: () => 'x',
        // Astro hands a loader a watcher only in dev.
        ...(dev ? { watcher: { on() {} } } : {})
      })
    }
  }

  for (const [name, drive] of Object.entries(drivers)) {
    fixtureTest(`${name}: a production build fails on an invalid document`, async ({ fixture }) => {
      // `contentmap build` exits 1 on this. Through the adapter, the document
      // vanished from the site and the build reported success.
      await seed(fixture)
      await fixture.write('content/broken.md', '---\nheading: no title\n---\nbody')
      await expect(drive(fixture.dir, false, () => {})).rejects.toThrow(BuildFailedError)
    })

    fixtureTest(`${name}: dev reports the failure and carries on`, async ({ fixture }) => {
      await seed(fixture)
      await fixture.write('content/broken.md', '---\nheading: no title\n---\nbody')
      const output: string[] = []
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
        output.push(String(chunk))
        return true
      })
      try {
        await drive(fixture.dir, true, text => output.push(text))
      } finally {
        stderr.mockRestore()
      }
      expect(output.join('\n')).toContain('broken.md')
    })

    fixtureTest(`${name}: reports a warning the build carried on past`, async ({ fixture }) => {
      // The http() loader warns when it serves a collection empty or from its
      // last fetch, because a build that quietly ships stale content is how a
      // bad deploy goes unnoticed. Through an adapter the warning was dropped.
      await seed(fixture)
      await fixture.write('contentmap.config.ts', DEGRADED)
      const output: string[] = []
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
        output.push(String(chunk))
        return true
      })
      try {
        await drive(fixture.dir, false, text => output.push(text))
      } finally {
        stderr.mockRestore()
      }
      expect(output.join('\n')).toContain('feed: fetch failed')
    })

    fixtureTest(`${name}: runs afterBuild exactly as the CLI does`, async ({ fixture }) => {
      await seed(fixture)
      await fixture.write('contentmap.config.ts', HOOKED)
      await drive(fixture.dir, false, () => {})
      const viaAdapter = await readFile(join(fixture.dir, 'public/titles.json'), 'utf8')

      await rm(join(fixture.dir, 'public'), { recursive: true, force: true })
      await createBuilder({ root: fixture.dir }).build()
      const viaCli = await readFile(join(fixture.dir, 'public/titles.json'), 'utf8')

      expect(viaAdapter).toBe(viaCli)
      expect(JSON.parse(viaAdapter)).toEqual(['A', 'B'])
    })
  }
})

describe('adapter lifecycles', () => {
  fixtureTest('one environment finishing does not disturb another', async ({ fixture }) => {
    // Vite 6+ runs a build per environment, so buildEnd fires more than once.
    // Tearing the builder down on the first would abort work the others are
    // still doing.
    await seed(fixture)
    const plugin = vitePlugin({ root: fixture.dir })
    await plugin.config?.({ root: fixture.dir })
    await plugin.configResolved?.({ root: fixture.dir, command: 'build' })
    await plugin.buildEnd?.()

    await expect(
      plugin.configResolved?.({ root: fixture.dir, command: 'build' })
    ).resolves.not.toThrow()
    const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(index).toContain('"a"')
  })

  fixtureTest('a config evaluated twice still builds once', async ({ fixture }) => {
    // SvelteKit evaluates the whole Vite config twice, which calls the plugin
    // factory twice. A guard held in one instance's closure does not span them.
    await seed(fixture)
    let builds = 0
    const observer = createBuilder({ root: fixture.dir })
    observer.on(e => {
      if (e.type === 'build:start') builds++
    })

    const first = vitePlugin({ root: fixture.dir })
    const second = vitePlugin({ root: fixture.dir })
    await Promise.all([
      (async () => {
        await first.config?.({ root: fixture.dir })
        await first.configResolved?.({ root: fixture.dir, command: 'build' })
      })(),
      (async () => {
        await second.config?.({ root: fixture.dir })
        await second.configResolved?.({ root: fixture.dir, command: 'build' })
      })()
    ])

    const index = await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')
    expect(index).toContain('"a"')
    await observer.close()
  })

  fixtureTest('the astro loader builds once for several collections', async ({ fixture }) => {
    // Astro calls load() per collection. Building the whole project each time
    // means N full builds for N collections.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const schema = z.object({ title: z.string() })
const posts = defineCollection({ name: 'posts', directory: 'content', include: '**/*.md', schema })
const notes = defineCollection({ name: 'notes', directory: 'content', include: '**/*.md', schema })
export default defineConfig({ collections: { posts, notes } })
`
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nx')

    let builds = 0
    const stored: string[] = []
    const context = (collection: string) => ({
      collection,
      store: {
        clear() {},
        set(entry: { id: string }) {
          stored.push(`${collection}:${entry.id}`)
        }
      },
      logger: {
        info(message: string) {
          if (message.includes('document')) builds++
        },
        warn() {}
      },
      parseData: async ({ data }: { data: Record<string, unknown> }) => data,
      generateDigest: () => 'digest'
    })

    const loader = contentmapLoader({ root: fixture.dir })
    await loader.load(context('posts') as never)
    await loader.load(context('notes') as never)

    expect(stored).toEqual(['posts:a', 'notes:a'])
    expect(builds).toBe(2)
    // Two collections must not cost two full builds of the whole project.
    expect(loader.buildCount).toBe(1)
  })
})
