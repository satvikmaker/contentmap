import { Module } from 'node:module'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { Builder } from '../../contentmap/src/index.ts'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { withContentmap } from '../src/index.ts'

const SRC = pathToFileURL(join(import.meta.dirname, '../../contentmap/src/index.ts')).href

async function seed(fixture: Fixture, extra = '') {
  await fixture.write(
    'contentmap.config.ts',
    `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string() })
})
export default defineConfig({ collections: { posts }${extra} })
`
  )
  await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
}

const built = async (dir: string): Promise<boolean> =>
  readdir(join(dir, '.contentmap')).then(
    () => true,
    () => false
  )

/** Everything written to stderr while `run` runs. */
async function stderrOf(run: () => Promise<unknown>): Promise<string> {
  const output: string[] = []
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    output.push(String(chunk))
    return true
  })
  try {
    await run()
  } finally {
    spy.mockRestore()
  }
  return output.join('')
}

const MARKER = 'CONTENTMAP_NEXT_BUILD'
const OPTIONS = 'CONTENTMAP_NEXT_OPTIONS'
const inherited = new Map<string, string | undefined>()
beforeEach(() => {
  for (const name of [MARKER, OPTIONS]) {
    inherited.set(name, process.env[name])
    delete process.env[name]
  }
})
afterEach(() => {
  for (const [name, value] of inherited) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('a function next.config', () => {
  fixtureTest('is wrapped, not spread into nothing', async ({ fixture }) => {
    // `{ ...fn }` copies nothing, so a config written as a function — which
    // Next documents — was silently replaced by `{}`.
    await seed(fixture)
    const config = withContentmap(
      (phase: string, { defaultConfig }: { defaultConfig: { basePath: string } }) => ({
        reactStrictMode: phase === 'phase-production-build',
        basePath: defaultConfig.basePath
      }),
      { root: fixture.dir, watch: false, logging: false }
    )
    expect(typeof config).toBe('function')

    const resolved = await config('phase-production-build', {
      defaultConfig: { basePath: '/docs' }
    })
    expect(resolved).toEqual({ reactStrictMode: true, basePath: '/docs' })
    // Next only compiles once the config resolves, so the content is there.
    expect(await readFile(join(fixture.dir, '.contentmap/posts/index.js'), 'utf8')).toContain('"a"')
  })

  fixtureTest('may be async', async ({ fixture }) => {
    await seed(fixture)
    const config = withContentmap(async () => ({ output: 'export' }), {
      root: fixture.dir,
      watch: false,
      logging: false
    })
    expect(await config()).toEqual({ output: 'export' })
  })
})

describe('a config another plugin copies', () => {
  // `withMDX(withContentmap(config))`: @next/mdx returns `{ ...config, webpack }`,
  // which dropped a non-enumerable `then`. Next stopped waiting for the first
  // build, and a failed build no longer failed `next build`.
  const webpack = (config: unknown) => config

  fixtureTest('still makes Next wait, and keeps what the plugin added', async ({ fixture }) => {
    await seed(fixture)
    const copied = {
      ...withContentmap(
        { reactStrictMode: true },
        { root: fixture.dir, watch: false, logging: false }
      ),
      webpack
    }
    const resolved = (await copied) as Record<string, unknown>
    expect(await built(fixture.dir)).toBe(true)
    expect(resolved).toEqual({ reactStrictMode: true, webpack })
    expect('then' in resolved).toBe(false)
    // Object.assign, as @next/bundle-analyzer does, copies it the same way.
    const assigned = Object.assign(
      {},
      withContentmap({ basePath: '/docs' }, { root: fixture.dir, watch: false, logging: false }),
      { webpack }
    )
    expect(await assigned).toEqual({ basePath: '/docs', webpack })
  })

  fixtureTest('still fails next build when the content build fails', async ({ fixture }) => {
    await seed(fixture, ", onValidationError: 'fail'")
    await fixture.write('content/b.md', '---\ntitle: 1\n---\nbody')
    const copied = {
      ...withContentmap({}, { root: fixture.dir, watch: false, logging: false }),
      webpack
    }
    await expect(stderrOf(async () => await copied)).rejects.toThrow()
  })
})

describe('a config that is itself awaited', () => {
  fixtureTest('a promise keeps the config it resolves to', async ({ fixture }) => {
    // Next awaits its config, so plugins may return a promise of one. Spread
    // like an object it copied nothing: `next build` ran without a single one
    // of the project's settings, and passed.
    await seed(fixture)
    const withOther = async (config: object) => ({ ...config, distDir: 'out' })
    const config = withContentmap(withOther({ basePath: '/docs' }), {
      root: fixture.dir,
      watch: false,
      logging: false
    })
    expect(await config).toEqual({ basePath: '/docs', distDir: 'out' })
    expect(await built(fixture.dir)).toBe(true)
  })

  fixtureTest('so does one that rejects', async ({ fixture }) => {
    await seed(fixture)
    const config = withContentmap(Promise.reject(new Error('no secrets file')), {
      root: fixture.dir,
      watch: false,
      logging: false
    })
    await expect(Promise.resolve(config)).rejects.toThrow('no secrets file')
  })

  fixtureTest('a second withContentmap waits for the first', async ({ fixture }) => {
    // A shared base config wraps one project, the app another. The outer
    // `then` replaced the inner one, so nobody waited for the inner build and
    // its errors were never seen.
    await seed(fixture)
    await fixture.write('base/contentmap.config.ts', await fixture.read('contentmap.config.ts'))
    await fixture.write('base/content/a.md', '---\ntitel: A\n---\nbody')
    const quiet = { watch: false, logging: false }
    const inner = withContentmap(
      { basePath: '/docs' },
      { root: join(fixture.dir, 'base'), ...quiet }
    )
    const outer = withContentmap(inner, { root: fixture.dir, ...quiet })
    await expect(Promise.resolve(outer)).rejects.toThrow('titel')

    await fixture.write('ok/contentmap.config.ts', await fixture.read('contentmap.config.ts'))
    await fixture.write('ok/content/a.md', '---\ntitle: A\n---\nbody')
    const both = withContentmap(
      withContentmap({ basePath: '/docs' }, { root: join(fixture.dir, 'ok'), ...quiet }),
      { root: fixture.dir, ...quiet }
    )
    expect(await both).toEqual({ basePath: '/docs' })
  })
})

describe('the project directory', () => {
  // Next does not chdir: `next build apps/web` from the repository root
  // evaluates apps/web/next.config with the root as cwd, and contentmap looked
  // for its config there.
  let cwd: string
  beforeEach(() => {
    cwd = process.cwd()
    ;(globalThis as Record<string, unknown>)['__withContentmap'] = withContentmap
  })
  afterEach(() => {
    process.chdir(cwd)
    delete (globalThis as Record<string, unknown>)['__withContentmap']
  })

  fixtureTest('is where next.config.ts is, as Next compiles it', async ({ fixture }) => {
    await seed(fixture, '')
    await fixture.write('elsewhere/.keep', '')
    process.chdir(join(fixture.dir, 'elsewhere'))

    // How Next loads next.config.ts: transpiled, then compiled as CommonJS
    // under this name, next to the original.
    const filename = join(fixture.dir, 'next.config.compiled.js')
    const module = new Module(filename)
    module.filename = filename
    ;(module as unknown as { _compile(code: string, file: string): void })._compile(
      'module.exports = globalThis.__withContentmap({}, { watch: false, logging: false })',
      filename
    )
    await module.exports

    expect(await built(fixture.dir)).toBe(true)
    expect(await built(join(fixture.dir, 'elsewhere'))).toBe(false)
  })

  fixtureTest('is where next.config.mjs is, loaded by URL', async ({ fixture }) => {
    await seed(fixture)
    await fixture.write('elsewhere/.keep', '')
    const file = await fixture.write(
      'next.config.mjs',
      'export default globalThis.__withContentmap({}, { watch: false, logging: false })\n'
    )
    process.chdir(join(fixture.dir, 'elsewhere'))

    const loaded = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as {
      default: unknown
    }
    await loaded.default

    expect(await built(fixture.dir)).toBe(true)
    expect(await built(join(fixture.dir, 'elsewhere'))).toBe(false)
  })

  // `root` and `config` were resolved from the shell's directory while the
  // default was not, so an option that worked in apps/web failed from the
  // repository root, or found another project's content.
  for (const [what, options, output] of [
    ['`root`', "{ root: '../content-package', watch: false, logging: false }", 'content-package'],
    [
      '`config`',
      "{ config: 'settings/contentmap.config.ts', watch: false, logging: false }",
      'web/settings'
    ]
  ] as const) {
    fixtureTest(`is what a relative ${what} starts from`, async ({ fixture }) => {
      await seed(fixture)
      const config = await fixture.read('contentmap.config.ts')
      await fixture.write(`${output}/contentmap.config.ts`, config)
      await fixture.write(`${output}/content/a.md`, '---\ntitle: A\n---\nbody')
      const file = await fixture.write(
        'web/next.config.mjs',
        `export default globalThis.__withContentmap({}, ${options})\n`
      )
      process.chdir(fixture.dir)
      const loaded = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as {
        default: unknown
      }
      await loaded.default
      expect(await built(join(fixture.dir, output))).toBe(true)
    })
  }

  fixtureTest('tells apart projects that name their config alike', async ({ fixture }) => {
    // Two apps in one custom server, each with `config: 'cms.config.ts'`. The
    // name alone said they were one project, and the second was never built.
    await seed(fixture)
    const config = await fixture.read('contentmap.config.ts')
    for (const app of ['one', 'two']) {
      await fixture.write(`${app}/cms.config.ts`, config)
      await fixture.write(`${app}/content/a.md`, '---\ntitle: A\n---\nbody')
      await withContentmap(
        {},
        { root: join(fixture.dir, app), config: 'cms.config.ts', watch: false, logging: false }
      )
      expect(await built(join(fixture.dir, app))).toBe(true)
    }
  })

  fixtureTest('is the app, not a shared next.config it calls', async ({ fixture }) => {
    // A monorepo keeps its common settings in a package, in a file that is
    // often called next.config too. Both are on the stack, and the shared one
    // is the nearer.
    await seed(fixture)
    await fixture.write(
      'packages/next-config/next.config.mjs',
      'export const create = config => globalThis.__withContentmap(config, { watch: false, logging: false })\n'
    )
    const file = await fixture.write(
      'next.config.mjs',
      "import { create } from './packages/next-config/next.config.mjs'\nexport default create({})\n"
    )
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as {
      default: unknown
    }
    await loaded.default
    expect(await built(fixture.dir)).toBe(true)
  })

  fixtureTest('is still the root you give it', async ({ fixture }) => {
    await seed(fixture)
    await withContentmap({}, { root: fixture.dir, watch: false, logging: false })
    expect(await built(fixture.dir)).toBe(true)
  })
})

describe('one content build per next build', () => {
  fixtureTest(
    'a worker process of the process that built does not build again',
    async ({ fixture }) => {
      // `next build` evaluates next.config again in each worker it starts: the
      // content built four times under webpack, twice under Turbopack, and
      // afterBuild ran each time.
      await seed(fixture)
      process.env[MARKER] = `${process.ppid}:${fixture.dir}`
      await withContentmap({}, { root: fixture.dir, watch: false, logging: false })
      expect(await built(fixture.dir)).toBe(false)
    }
  )

  fixtureTest('nor does a worker thread of it', async ({ fixture }) => {
    // Turbopack's worker is a thread: the same pid, and a copy of the
    // environment the main thread had when it started it.
    await seed(fixture)
    vi.resetModules()
    vi.doMock('node:worker_threads', () => ({ isMainThread: false }))
    try {
      const inThread = (
        (await import('../src/index.ts')) as { withContentmap: typeof withContentmap }
      ).withContentmap
      process.env[MARKER] = `${process.pid}:${fixture.dir}`
      await inThread({}, { root: fixture.dir, watch: false, logging: false })
      expect(await built(fixture.dir)).toBe(false)
    } finally {
      vi.doUnmock('node:worker_threads')
      vi.resetModules()
    }
  })

  fixtureTest(
    'the main thread does not mistake its own marker for a parent',
    async ({ fixture }) => {
      await seed(fixture)
      process.env[MARKER] = `${process.pid}:${fixture.dir}`
      await withContentmap({}, { root: fixture.dir, watch: false, logging: false })
      expect(await built(fixture.dir)).toBe(true)
    }
  )

  fixtureTest('the process that builds marks it for its workers', async ({ fixture }) => {
    await seed(fixture)
    const config = withContentmap({}, { root: fixture.dir, watch: false, logging: false })
    // Set while next.config evaluates, before anything is awaited: that is
    // when Next copies the environment it hands its workers.
    expect(process.env[MARKER]).toBe(`${process.pid}:${fixture.dir}`)
    await config
  })

  fixtureTest(
    'a marker for another project, or from further up, is not this build',
    async ({ fixture }) => {
      await seed(fixture)
      process.env[MARKER] = `${process.ppid}:/some/other/project`
      await withContentmap({}, { root: fixture.dir, watch: false, logging: false })
      expect(await built(fixture.dir)).toBe(true)
    }
  )

  fixtureTest('nor is one left by a process that is not the parent', async ({ fixture }) => {
    await seed(fixture)
    process.env[MARKER] = `999999999:${fixture.dir}`
    await withContentmap({}, { root: fixture.dir, watch: false, logging: false })
    expect(await built(fixture.dir)).toBe(true)
  })
})

describe('a custom server', () => {
  /** Have Next's modules loaded, as the process that calls withContentmap has. */
  function loaded(...files: string[]): () => void {
    const cache = (Module as unknown as { _cache: Record<string, unknown> })._cache
    const paths = files.map(file => `/app/node_modules/next/dist/${file}`)
    for (const path of paths) cache[path] = {}
    return () => {
      for (const path of paths) delete cache[path]
    }
  }

  for (const [what, nodeEnv, files, builds] of [
    ['serving a build does not build again', 'production', ['server/next.js'], false],
    ['in dev does', 'development', ['server/next.js'], true],
    [
      'is not a program that calls the build',
      'production',
      ['server/next.js', 'build/index.js'],
      true
    ]
  ] as const) {
    fixtureTest(what, async ({ fixture }) => {
      // It loads next.config like `next start`, which never built, and where
      // the content sources are not deployed it could not start.
      await seed(fixture)
      vi.stubEnv('NODE_ENV', nodeEnv)
      const unload = loaded(...files)
      try {
        await withContentmap({}, { root: fixture.dir, watch: false, logging: false })
      } finally {
        unload()
        vi.unstubAllEnvs()
      }
      expect(await built(fixture.dir)).toBe(builds)
    })
  }
})

describe('warnings', () => {
  // `contentmap build` prints these. Under `next build` and `next dev` only
  // errors were ever printed, so a misspelt key went unreported.
  const SKIP = ", onValidationError: 'skip'"

  fixtureTest('a production build prints them', async ({ fixture }) => {
    await seed(fixture, SKIP)
    await fixture.write('content/typo.md', '---\ntitel: Typo\n---\nbody')
    const output = await stderrOf(() => withContentmap({}, { root: fixture.dir, watch: false }))
    expect(output).toContain('typo.md')
    expect(output).toContain('"titel"')
  })

  fixtureTest('so does dev, on each build', async ({ fixture }) => {
    await seed(fixture, SKIP)
    await fixture.write('content/typo.md', '---\ntitel: Typo\n---\nbody')
    const env = process.env['NODE_ENV']
    process.env['NODE_ENV'] = 'development'
    try {
      const output = await stderrOf(() =>
        withContentmap({}, { root: fixture.dir, watch: false, logging: false })
      )
      expect(output).toContain('"titel"')
    } finally {
      process.env['NODE_ENV'] = env
    }
  })
})

describe('the dev process', () => {
  let env: string | undefined
  beforeEach(() => {
    env = process.env['NODE_ENV']
    process.env['NODE_ENV'] = 'development'
  })
  afterEach(() => {
    process.env['NODE_ENV'] = env
  })

  fixtureTest('says when a restarted server has options it cannot apply', async ({ fixture }) => {
    // Next 13 to 15 evaluate next.config in the CLI's process, which builds
    // and watches, and again in the server they fork. Editing next.config
    // restarts only the server, so `drafts: false` saved there did nothing
    // until `next dev` was stopped, and nothing said so.
    await seed(fixture)
    const options = { root: fixture.dir, watch: false, logging: false }
    await withContentmap({}, options)
    // The fork: its parent is the process that built, and its environment a copy.
    process.env[MARKER] = process.env[MARKER]!.replace(/^\d+/, String(process.ppid))
    const environment = { ...process.env }
    expect(await stderrOf(async () => withContentmap({}, { ...options }))).toBe('')

    Object.assign(process.env, environment)
    const changed = { ...options, drafts: false }
    const output = await stderrOf(async () => {
      // A server may evaluate its config more than once.
      withContentmap({}, changed)
      process.env[MARKER] = environment[MARKER]
      withContentmap({}, changed)
    })
    expect(output.match(/stop `next dev` and start it again/g)).toHaveLength(1)
  })

  fixtureTest('leaves Ctrl-C to whoever owns the process', async ({ fixture }) => {
    // Node exits on SIGINT only while nothing listens for it. `next dev` has
    // a handler that exits; a custom server (`node server.js`) usually has
    // none, and ours closed the watcher and left the server running, so it
    // took a second Ctrl-C to stop it.
    await seed(fixture)
    const listening = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]
    const before = listening()
    // Nothing here could close a real watcher, which is rather the point.
    const watch = vi.spyOn(Builder.prototype, 'watch').mockResolvedValue({} as never)
    try {
      await withContentmap({}, { root: fixture.dir, logging: false })
      expect(watch).toHaveBeenCalled()
      expect(listening()).toEqual(before)
    } finally {
      watch.mockRestore()
    }
  })

  // The parent's id is 1 both for a child whose parent has exited and for one
  // whose parent is process 1. Only the first is the orphan Next leaves
  // behind; the second is `next dev` in a container, where content was never
  // built and every import of contentmap/generated failed.
  for (const [what, send, connected, builds] of [
    ['builds when `next dev` is process 1 of a container', () => true, true, true],
    ['builds when an init started a custom server', undefined, undefined, true],
    ['does not build in an orphan', () => true, false, false]
  ] as const) {
    fixtureTest(what, async ({ fixture }) => {
      await seed(fixture)
      // A stand-in, because the real one cannot be changed everywhere: Node 22
      // goes on answering `ppid` with the real id, and Deno refuses.
      const stubs: Record<PropertyKey, unknown> = { ppid: 1, send, connected }
      const real = process
      vi.stubGlobal(
        'process',
        new Proxy(real, {
          get: (target, key) => (key in stubs ? stubs[key] : Reflect.get(target, key))
        })
      )
      let config: unknown
      try {
        expect(process.ppid).toBe(1)
        config = withContentmap({}, { root: fixture.dir, watch: false, logging: false })
      } finally {
        // Before anything is awaited: Vitest talks to this process over the
        // same channel, and whether to build is decided by now.
        vi.stubGlobal('process', real)
      }
      await config
      expect(await built(fixture.dir)).toBe(builds)
    })
  }
})

describe('drafts', () => {
  for (const [what, env, options, included] of [
    ['`next dev` includes them', 'development', {}, true],
    ['`next build` leaves them out', 'production', {}, false],
    ['`drafts: true` includes them in a build', 'production', { drafts: true }, true]
  ] as const) {
    fixtureTest(what, async ({ fixture }) => {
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
      const before = process.env['NODE_ENV']
      process.env['NODE_ENV'] = env
      try {
        const output = await stderrOf(() =>
          withContentmap({}, { root: fixture.dir, watch: false, ...options })
        )
        expect(output).toContain(`1 draft(s) ${included ? 'included' : 'left out'}`)
      } finally {
        process.env['NODE_ENV'] = before
      }
      const index = await fixture.read('.contentmap/posts/index.js')
      expect(index.includes('Wip')).toBe(included)
    })
  }
})
