import { describe, expect, it } from 'vitest'
import { rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBuilder } from '../src/builder.ts'
import { run } from '../src/cli/run.ts'
import { init } from '../src/cli/init.ts'
import { codeFrame } from '../src/diagnostics/frame.ts'
import { fixtureTest } from './helpers.ts'

const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

const config = (body: string): string =>
  `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}\n` +
  `import { z } from 'zod'\n\n${body}\n`

const POSTS = `
const posts = defineCollection({
  name: 'posts',
  directory: 'content',
  include: '**/*.md',
  schema: z.object({ title: z.string() }),
  transform: doc => ({ ...doc, upper: doc.title.toUpperCase() })
})
export default defineConfig({ collections: { posts } })
`

/** Capture what the CLI writes, so assertions read the real output. */
async function capture(
  fn: () => Promise<number>
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const stdout = process.stdout.write.bind(process.stdout)
  const stderr = process.stderr.write.bind(process.stderr)
  process.stdout.write = (chunk: string | Uint8Array): boolean => (out.push(String(chunk)), true)
  process.stderr.write = (chunk: string | Uint8Array): boolean => (err.push(String(chunk)), true)
  try {
    return { code: await fn(), out: out.join(''), err: err.join('') }
  } finally {
    process.stdout.write = stdout
    process.stderr.write = stderr
  }
}

describe('phase timing', () => {
  fixtureTest('reports every pipeline stage, and only leaves', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    for (let i = 0; i < 5; i++) {
      await fixture.write(`content/p${i}.md`, `---\ntitle: P${i}\n---\nBody`)
    }

    const result = await createBuilder({ root: fixture.dir }).build()

    // The stages a build actually passes through. Timing an envelope as well as
    // its contents produces a table whose largest row is an alias for several
    // of the others, which reads as a finding and is really an artefact.
    expect(Object.keys(result.phases).sort()).toEqual(
      ['config', 'emit', 'parse', 'read', 'transform', 'validate'].sort()
    )
    for (const ms of Object.values(result.phases)) expect(ms).toBeGreaterThanOrEqual(0)
  })

  fixtureTest('starts each build from zero rather than accumulating', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')

    const builder = createBuilder({ root: fixture.dir })
    const first = await builder.build()
    const second = await builder.build()

    // The second build is a cache hit, so nothing is parsed. If the map
    // accumulated instead of resetting, build one's `parse` would still be
    // sitting there — which is the failure this pins, and it needs no timing
    // threshold to detect.
    expect(first.phases['parse']).toBeTypeOf('number')
    expect(second.phases['parse']).toBeUndefined()
  })
})

describe('cli', () => {
  fixtureTest(
    'rejects a non-numeric --concurrency instead of passing NaN down',
    async ({ fixture }) => {
      await fixture.write('contentmap.config.ts', config(POSTS))
      await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')

      // NaN would reach the builder as an unbounded fan-out and blow the
      // file-descriptor limit on a large corpus.
      const { code, err } = await capture(() =>
        run(['build', '--concurrency', 'abc', '--config', `${fixture.dir}/contentmap.config.ts`])
      )

      expect(code).toBe(1)
      expect(err).toContain('--concurrency expects a non-negative number')
    }
  )

  fixtureTest('rejects a misspelled policy or format, with a did-you-mean', async ({ fixture }) => {
    // Any string was accepted. `--on-validation-error wran` matched none of
    // the policy checks and behaved like `skip`: invalid documents vanished.
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')
    const path = `${fixture.dir}/contentmap.config.ts`

    const policy = await capture(() =>
      run(['build', '--on-validation-error', 'wran', '--config', path])
    )
    expect(policy.code).toBe(1)
    expect(policy.err).toContain('--on-validation-error')
    expect(policy.err).toContain('Did you mean "warn"?')

    const format = await capture(() => run(['build', '--format', 'bundel', '--config', path]))
    expect(format.code).toBe(1)
    expect(format.err).toContain('Did you mean "bundle"?')
  })

  fixtureTest('build and check print what ctx.logger says', async ({ fixture }) => {
    // Only `dev` subscribed to log events, so a transform's warning — and the
    // builder's own, such as an asset outside the root — vanished from every
    // `build` and every CI run of `check`.
    await fixture.write(
      'contentmap.config.ts',
      config(
        POSTS.replace(
          'transform: doc => ({',
          "transform: (doc, ctx) => (ctx.logger.warn('heads up from ' + doc.title), ctx.logger.debug('quiet detail'), {"
        )
      )
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')
    const path = `${fixture.dir}/contentmap.config.ts`

    for (const command of ['build', 'check']) {
      const { code, err } = await capture(() => run([command, '--config', path]))
      expect(code).toBe(0)
      expect(err, command).toContain('heads up from A')
      expect(err, command).not.toContain('quiet detail')
    }
    const verbose = await capture(() => run(['build', '--verbose', '--config', path]))
    expect(verbose.err).toContain('quiet detail')
    const silent = await capture(() => run(['build', '--silent', '--config', path]))
    expect(silent.err).not.toContain('heads up')
  })

  fixtureTest('suggests a validation policy only for validation errors', async ({ fixture }) => {
    // Every failed build ended with "Run with --on-validation-error=warn",
    // even when nothing failed validation, and `warn` keeps documents that
    // break their own types. `skip` builds the rest, as Contentlayer did.
    const path = `${fixture.dir}/contentmap.config.ts`
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: 1\n---\nBody')

    const invalid = await capture(() => run(['build', '--config', path]))
    expect(invalid.code).toBe(1)
    expect(invalid.err).toContain('--on-validation-error=skip')
    expect(invalid.err).not.toContain('--on-validation-error=warn')

    await fixture.write(
      'contentmap.config.ts',
      config(
        POSTS.replace(
          'transform: doc => ({ ...doc, upper: doc.title.toUpperCase() })',
          "transform: () => { throw new Error('boom') }"
        )
      )
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')
    const broken = await capture(() => run(['build', '--config', path]))
    expect(broken.code).toBe(1)
    expect(broken.err).toContain('boom')
    expect(broken.err).not.toContain('--on-validation-error')
  })

  fixtureTest('--silent prints errors and nothing else', async ({ fixture }) => {
    // "Errors only", says --help; the unknown-field warning printed anyway.
    const path = `${fixture.dir}/contentmap.config.ts`
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\ncatgeory: x\n---\nBody')
    const warned = await capture(() => run(['build', '--silent', '--config', path]))
    expect(warned.code).toBe(0)
    expect(warned.err).toBe('')

    await fixture.write('content/b.md', '---\ntitle: 2\n---\nBody')
    const failed = await capture(() => run(['build', '--silent', '--config', path]))
    expect(failed.code).toBe(1)
    expect(failed.err).toContain('b.md')
    expect(failed.err).not.toContain('catgeory')
  })

  fixtureTest('format "both" is refused, and the error says what to use', async ({ fixture }) => {
    // Deprecated in 1.3 and removed in 2.0. It is not close to either format
    // that is left, so "did you mean" had nothing to offer.
    const path = `${fixture.dir}/contentmap.config.ts`
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')
    await fixture.write('contentmap.config.ts', config(POSTS))
    const flag = await capture(() => run(['build', '--format', 'both', '--config', path]))
    expect(flag.code).toBe(1)
    expect(flag.err).toContain('"both" was removed in 2.0')

    for (const edit of [
      "collections: { posts }, output: { format: 'both' }",
      "collections: { posts: { ...posts, format: 'both' } }"
    ]) {
      await fixture.write(
        'contentmap.config.ts',
        config(POSTS.replace('collections: { posts }', edit))
      )
      await expect(createBuilder({ root: fixture.dir }).build()).rejects.toMatchObject({
        name: 'ConfigError',
        hint: expect.stringContaining('It wrote exactly what "modules" writes')
      })
    }
  })

  fixtureTest('-o and --cache-dir start from where the command runs', async ({ fixture }) => {
    // `-c` always did. The other two started from the config's directory, so
    // in a monorepo one command line used two starting points.
    await fixture.write('apps/web/content/a.md', '---\ntitle: A\n---\nBody')
    await fixture.write('apps/web/contentmap.config.ts', config(POSTS))
    const cwd = process.cwd()
    process.chdir(fixture.dir)
    try {
      const flags = ['-c', 'apps/web/contentmap.config.ts', '-o', 'out', '--cache-dir', 'cache']
      expect((await capture(() => run(['build', ...flags]))).code).toBe(0)
    } finally {
      process.chdir(cwd)
    }
    await expect(fixture.read('out/posts/index.js')).resolves.toContain('"A"')
    await expect(stat(`${fixture.dir}/cache`)).resolves.toBeTruthy()
    await expect(stat(`${fixture.dir}/apps/web/out`)).rejects.toThrow()
  })

  fixtureTest('warns about an option that does not exist', async ({ fixture }) => {
    // The types refuse it, but a build only strips them, so a misspelt option
    // did nothing and nothing said so.
    await fixture.write('content/a.md', '---\ntitle: A\n---\n')
    await fixture.write(
      'contentmap.config.ts',
      config(
        POSTS.replace(
          'collections: { posts }',
          "collections: { posts: { ...posts, heavvy: [] } }, onValidationErrors: 'warn', output: { directory: 'x' }"
        )
      )
    )
    const warnings: Error[] = []
    const onWarning = (w: Error) => warnings.push(w)
    process.on('warning', onWarning)
    try {
      expect((await createBuilder({ root: fixture.dir }).build()).errors).toBe(0)
      await new Promise(r => setImmediate(r))
    } finally {
      process.off('warning', onWarning)
    }
    expect(
      warnings
        .filter(w => (w as { code?: string }).code === 'CM_UNKNOWN_OPTION')
        .map(w => w.message)
    ).toEqual([
      'The config has an option contentmap does not know, "onValidationErrors", which is ignored. Did you mean "onValidationError"?',
      '`output` has an option contentmap does not know, "directory", which is ignored.',
      'Collection "posts" has an option contentmap does not know, "heavvy", which is ignored. Did you mean "heavy"?'
    ])
  })

  fixtureTest('rejects a misspelled policy in the config', async ({ fixture }) => {
    for (const [key, value] of [
      ['onValidationError', "'wran'"],
      ['onUnknownField', "'fial'"],
      ['output', "{ format: 'module' }"],
      ['output', "{ types: 'trampolin' }"]
    ] as const) {
      await fixture.write(
        'contentmap.config.ts',
        config(POSTS.replace('collections: { posts }', `collections: { posts }, ${key}: ${value}`))
      )
      await expect(
        createBuilder({ root: fixture.dir }).build(),
        `${key}: ${value}`
      ).rejects.toThrow(/must be one of/)
    }
  })

  fixtureTest('--verbose prints the phase table it promises', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')

    const { code, err } = await capture(() =>
      run(['build', '--verbose', '--config', `${fixture.dir}/contentmap.config.ts`])
    )

    expect(code).toBe(0)
    expect(err).toContain('cumulative')
    expect(err).toContain('parse')
    // The numbers overlap, so claiming they partition the total would be a lie.
    expect(err).toContain('do not sum to it')
  })

  fixtureTest('--json carries phases for per-commit tracking', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')

    const { out } = await capture(() =>
      run(['build', '--json', '--config', `${fixture.dir}/contentmap.config.ts`])
    )

    const parsed = JSON.parse(out) as { phases: Record<string, number> }
    expect(parsed.phases['parse']).toBeTypeOf('number')
  })

  fixtureTest('--version reports the installed version, not a literal', async () => {
    const { code, out } = await capture(() => run(['--version']))
    expect(code).toBe(0)
    // Read from the manifest beside the bundle; 'unknown' would mean the lookup
    // broke, which is the failure this guards.
    expect(out.trim()).not.toBe('unknown')
    expect(out.trim()).toMatch(/^\d+\.\d+\.\d+/)
  })
})

describe('init', () => {
  fixtureTest('names the packages a scaffolded project still needs', async ({ fixture }) => {
    // The generated config imports contentmap and zod. Scaffolding a project
    // that cannot build, then failing on the next command with "Cannot find
    // module 'zod'", is a worse first run than one extra line of output.
    await fixture.write(
      'package.json',
      JSON.stringify({ name: 'x', dependencies: { next: '^16' } })
    )

    const result = await init({ root: fixture.dir })

    expect(result.install).toContain('contentmap')
    expect(result.install).toContain('zod')
    expect(result.install).toContain('@contentmap/next')
  })

  fixtureTest('does not ask for what is already installed', async ({ fixture }) => {
    await fixture.write(
      'package.json',
      JSON.stringify({ name: 'x', dependencies: { next: '^16', zod: '^4', contentmap: '^1' } })
    )

    const result = await init({ root: fixture.dir })

    expect(result.install).toEqual(['@contentmap/next'])
  })
})

describe('cache directory', () => {
  fixtureTest('can live outside the output directory', async ({ fixture }) => {
    // CI mounts a cache volume, and a bundler that cleans its own output
    // directory should not be able to take the cache with it.
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')

    const cacheDir = join(fixture.dir, 'node_modules/.cache/contentmap')
    await createBuilder({ root: fixture.dir, cacheDir }).build()

    await expect(stat(join(cacheDir, 'assets.json'))).resolves.toBeTruthy()
    // And nothing was left in the default location.
    await expect(stat(join(fixture.dir, '.contentmap/.cache'))).rejects.toThrow()
  })

  fixtureTest('survives a clean that wipes the output directory', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')

    const cacheDir = join(fixture.dir, 'node_modules/.cache/contentmap')
    await createBuilder({ root: fixture.dir, cacheDir }).build()
    await createBuilder({ root: fixture.dir, cacheDir, clean: true }).build()

    await expect(stat(join(cacheDir, 'assets.json'))).resolves.toBeTruthy()
  })

  fixtureTest('refuses to be the output directory itself', async ({ fixture }) => {
    // There is no honest clean in that configuration: removing the directory
    // destroys the cache, keeping it makes --clean a silent no-op.
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')

    await expect(
      createBuilder({ root: fixture.dir, cacheDir: join(fixture.dir, '.contentmap') }).build()
    ).rejects.toThrow(/must not be the output directory/)
  })

  fixtureTest('a clean still removes generated documents', async ({ fixture }) => {
    // Keeping the cache must not turn --clean into a no-op: a document deleted
    // from disk has to disappear from the output too.
    await fixture.write('contentmap.config.ts', config(POSTS))
    await fixture.write('content/a.md', '---\ntitle: A\n---\nBody')
    await fixture.write('content/b.md', '---\ntitle: B\n---\nBody')
    await createBuilder({ root: fixture.dir }).build()
    await expect(stat(join(fixture.dir, '.contentmap/posts/b.js'))).resolves.toBeTruthy()

    await rm(join(fixture.dir, 'content/b.md'))
    await createBuilder({ root: fixture.dir, clean: true }).build()

    await expect(stat(join(fixture.dir, '.contentmap/posts/b.js'))).rejects.toThrow()
    await expect(stat(join(fixture.dir, '.contentmap/posts/a.js'))).resolves.toBeTruthy()
  })
})

describe('code frame', () => {
  it('never points past the end of the line', () => {
    // jiti reports positions in its own compiled output, so a column can exceed
    // the original line. A caret floating far past the last character points at
    // nothing while implying the line runs on.
    const frame = codeFrame("import { x } from 'y'\n", { line: 1, column: 221 })
    const caret = frame.split('\n').find(l => l.includes('^')) ?? ''

    expect(caret.indexOf('^')).toBeLessThanOrEqual(frame.split('\n')[0]?.length ?? 0)
  })
})
