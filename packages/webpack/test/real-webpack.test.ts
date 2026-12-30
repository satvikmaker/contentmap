import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import webpack, { type Compiler, type Configuration, type MultiCompiler } from 'webpack'
import { Builder } from '../../contentmap/src/index.ts'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { ContentmapWebpackPlugin, type WebpackPluginOptions } from '../src/index.ts'

/*
 * webpack.test.ts hands the plugin an object shaped like a compiler. What is
 * tested here is how the plugin follows webpack through several compiles and
 * several compilers, and a stand-in would only repeat what we assume of it.
 */

const SRC = pathToFileURL(join(import.meta.dirname, '../../contentmap/src/index.ts')).href

const CONFIG = `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), draft: z.boolean().default(false) }),
  draft: doc => doc.draft
})
export default defineConfig({ collections: { posts } })
`

async function seed(fixture: Fixture, dir = '.'): Promise<void> {
  await fixture.write(join(dir, 'contentmap.config.ts'), CONFIG)
  await fixture.write(join(dir, 'content/a.md'), '---\ntitle: A\n---\nbody')
  await fixture.write(join(dir, 'entry.js'), 'console.log(1)\n')
}

function configFor(
  fixture: Fixture,
  { name = 'main', options, ...rest }: Configuration & { options?: WebpackPluginOptions } = {}
): Configuration {
  return {
    name,
    mode: 'production',
    context: fixture.dir,
    entry: join(fixture.dir, 'entry.js'),
    output: { path: join(fixture.dir, 'dist', name) },
    plugins: [new ContentmapWebpackPlugin(options ?? { root: fixture.dir })],
    ...rest
  }
}

const run = (compiler: Compiler | MultiCompiler): Promise<void> =>
  new Promise((resolve, reject) => {
    compiler.run((error: Error | null) => (error ? reject(error) : resolve()))
  })

/** Start watching, and wait for the first compile. */
const watch = (compiler: Compiler | MultiCompiler): Promise<void> =>
  new Promise((resolve, reject) => {
    compiler.watch({}, (error: Error | null) => (error ? reject(error) : resolve()))
  })

const close = (compiler: Compiler | MultiCompiler): Promise<void> =>
  new Promise(resolve => compiler.close(() => resolve()))

const index = (fixture: Fixture, dir = '.contentmap'): Promise<string> =>
  fixture.read(join(dir, 'posts/index.js'))

/** Save a post, again every second as a watcher may miss the first, until it is built. */
async function edit(fixture: Fixture, title: string): Promise<boolean> {
  const end = Date.now() + 10_000
  for (let last = 0; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) {
    if (Date.now() - last > 1_000) {
      last = Date.now()
      await fixture.write('content/a.md', `---\ntitle: ${title}\n---\nbody`)
    }
    if ((await index(fixture)).includes(title)) return true
  }
  return false
}

describe('the project directory', { timeout: 40_000 }, () => {
  // webpack asks for an absolute `context` so that a config works from any
  // directory. The plugin looked in the current one all the same, so
  // `webpack -c apps/web/webpack.config.js` found no contentmap config, or in
  // a repository that has one at its root, the wrong one.
  let cwd: string
  beforeEach(() => {
    cwd = process.cwd()
  })
  afterEach(() => process.chdir(cwd))

  const build = async (configuration: Configuration): Promise<void> => {
    const compiler = webpack(configuration)
    await run(compiler).finally(() => close(compiler))
  }
  /** The app in `web`, with webpack started from the directory above it. */
  const web = (fixture: Fixture, options: WebpackPluginOptions = {}): Configuration =>
    configFor(fixture, {
      context: join(fixture.dir, 'web'),
      entry: join(fixture.dir, 'web/entry.js'),
      options
    })

  fixtureTest('is webpack’s context', async ({ fixture }) => {
    await seed(fixture, 'web')
    await seed(fixture)
    process.chdir(fixture.dir)
    await build(web(fixture))
    expect(await index(fixture, 'web/.contentmap')).toContain('"a"')
    await expect(index(fixture)).rejects.toThrow('ENOENT')
  })

  fixtureTest('also for a relative `config`', async ({ fixture }) => {
    await seed(fixture, 'web/settings')
    await fixture.write('web/entry.js', 'console.log(1)\n')
    process.chdir(fixture.dir)
    await build(web(fixture, { config: 'settings/contentmap.config.ts' }))
    expect(await index(fixture, 'web/settings/.contentmap')).toContain('"a"')
  })

  fixtureTest('is the current one where the context has no config', async ({ fixture }) => {
    // `context: resolve(__dirname, 'src')` is in webpack's own documentation,
    // with webpack started beside its config. Two of them are one project.
    await seed(fixture)
    process.chdir(fixture.dir)
    const [client, server] = ['client', 'server'].map(name =>
      configFor(fixture, { name, context: join(fixture.dir, 'src', name), options: {} })
    )
    await fixture.write('src/client/.keep', '')
    await fixture.write('src/server/.keep', '')
    const compiler = webpack([client!, server!])
    const builds = vi.spyOn(Builder.prototype, 'build')
    try {
      await run(compiler)
      expect(await index(fixture)).toContain('"a"')
      expect(builds).toHaveBeenCalledTimes(1)
    } finally {
      builds.mockRestore()
      await close(compiler)
    }
  })

  fixtureTest('is said when there is none', async ({ fixture }) => {
    await fixture.write('web/entry.js', 'console.log(1)\n')
    process.chdir(fixture.dir)
    await expect(build(web(fixture))).rejects.toThrow(
      `No contentmap config found in ${join(fixture.dir, 'web')}, webpack's \`context\``
    )
  })
})

describe('one compiler run more than once', { timeout: 40_000 }, () => {
  // `compiler.run()` may be called again once it is done, as a build script
  // that watches for itself does. The content was built for the first run
  // only: later ones bundled what it found, or failed again on what it failed
  // on, whatever had been fixed since.
  fixtureTest('builds the content for each run', async ({ fixture }) => {
    await seed(fixture)
    const compiler = webpack(configFor(fixture))
    try {
      await run(compiler)
      await fixture.write('content/a.md', '---\ntitle: Second\n---\nbody')
      await run(compiler)
      expect(await index(fixture)).toContain('Second')

      await fixture.write('content/a.md', '---\nheading: no title\n---\nbody')
      await expect(run(compiler)).rejects.toThrow('a.md')
      await fixture.write('content/a.md', '---\ntitle: Fixed\n---\nbody')
      await run(compiler)
      expect(await index(fixture)).toContain('Fixed')
    } finally {
      await close(compiler)
    }
  })

  fixtureTest('but once for all the compilers of a run', async ({ fixture }) => {
    // And once however many child compilers a plugin starts, which fire the
    // same hook as a compile of their own.
    await seed(fixture)
    const config = await fixture.read('contentmap.config.ts')
    await fixture.write(
      'contentmap.config.ts',
      `import { appendFileSync } from 'node:fs'\n${config}`.replace(
        '{ collections: { posts } }',
        `{ collections: { posts }, afterBuild: () => appendFileSync(${JSON.stringify(join(fixture.dir, 'builds'))}, '.') }`
      )
    )
    const child = {
      apply: (compiler: Compiler) =>
        compiler.hooks.make.tapPromise('child', async compilation => {
          await new Promise<void>((resolve, reject) =>
            compilation
              .createChildCompiler('child', {}, [])
              .runAsChild(error => (error ? reject(error) : resolve()))
          )
        })
    }
    const compiler = webpack(
      ['one', 'two'].map(name => {
        const one = configFor(fixture, { name })
        return { ...one, plugins: [...one.plugins!, child] }
      })
    )
    try {
      await run(compiler)
      expect(await fixture.read('builds')).toBe('.')
      await run(compiler)
      expect(await fixture.read('builds')).toBe('..')
    } finally {
      await close(compiler)
    }
  })
})

describe('several compilers of one project', { timeout: 40_000 }, () => {
  fixtureTest('keep rebuilding after one of them closes', async ({ fixture }) => {
    // They share one builder. The first to close took it along, and the other
    // went on watching with content that no longer changed.
    await seed(fixture)
    const [first, second] = ['one', 'two'].map(name => webpack(configFor(fixture, { name })))
    try {
      await Promise.all([watch(first!), watch(second!)])
      expect(await edit(fixture, 'Both open')).toBe(true)
      await close(first!)
      expect(await edit(fixture, 'One open')).toBe(true)
    } finally {
      await close(second!)
    }
  })

  // `[{ mode: 'development' }, { mode: 'production' }]` under `--watch`. They
  // share one build, made for whichever compiled first, so the development
  // bundle had its drafts shipped in the production one.
  for (const order of [
    ['development', 'production'],
    ['production', 'development']
  ] as const) {
    fixtureTest(`leave drafts out of a production one, ${order[0]} first`, async ({ fixture }) => {
      await seed(fixture)
      await fixture.write('content/wip.md', '---\ntitle: Wip\ndraft: true\n---\nbody')
      const compiler = webpack(order.map(mode => configFor(fixture, { name: mode, mode })))
      try {
        await watch(compiler)
        expect(await index(fixture)).not.toContain('Wip')
      } finally {
        await close(compiler)
      }
    })
  }

  fixtureTest('do not hand a dev server’s drafts to a later build', async ({ fixture }) => {
    await seed(fixture)
    await fixture.write('content/wip.md', '---\ntitle: Wip\ndraft: true\n---\nbody')
    const server = webpack(configFor(fixture, { name: 'dev', mode: 'development' }))
    try {
      await watch(server)
      expect(await index(fixture)).toContain('Wip')
      const build = webpack(configFor(fixture))
      await run(build).finally(() => close(build))
      expect(await index(fixture)).not.toContain('Wip')
    } finally {
      await close(server)
    }
  })

  fixtureTest('fail a one-off build that a watching one would report', async ({ fixture }) => {
    // Sharing the watching one's build, it shared its tolerance as well: the
    // invalid post was missing from the bundle, and the build passed.
    await seed(fixture)
    await fixture.write('content/broken.md', '---\nheading: no title\n---\nbody')
    const watching = webpack(configFor(fixture, { name: 'watching' }))
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      await watch(watching)
      const build = webpack(configFor(fixture))
      await expect(run(build).finally(() => close(build))).rejects.toThrow('broken.md')
    } finally {
      stderr.mockRestore()
      await close(watching)
    }
  })
})

describe('a changed output.dir', { timeout: 40_000 }, () => {
  fixtureTest('is said to need webpack started again', async ({ fixture }) => {
    // webpack keeps the alias it resolved with first. Bundles went on reading
    // the old directory, which nothing writes any more, without a word.
    await seed(fixture)
    const compiler = webpack(configFor(fixture))
    let output = ''
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
      output += String(chunk)
      return true
    })
    try {
      await watch(compiler)
      expect(await edit(fixture, 'Before')).toBe(true)
      expect(output).not.toContain('output.dir')

      const moved = CONFIG.replace('{ collections:', "{ output: { dir: 'moved' }, collections:")
      const end = Date.now() + 10_000
      while (Date.now() < end && !output.includes('output.dir')) {
        await fixture.write('contentmap.config.ts', moved)
        await new Promise(resolve => setTimeout(resolve, 1_000))
      }
      expect(output).toContain('`output.dir` changed. Start webpack again')
      await fixture.write('content/a.md', '---\ntitle: After\n---\nbody')
      await vi.waitFor(async () => expect(await index(fixture, 'moved')).toContain('After'), 10_000)
      expect(output.match(/`output\.dir` changed/g)).toHaveLength(1)
    } finally {
      stderr.mockRestore()
      await close(compiler)
    }
  })
})
