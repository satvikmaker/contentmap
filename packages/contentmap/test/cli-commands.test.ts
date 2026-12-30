import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { run } from '../src/cli/run.ts'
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

/** Capture what a command writes, so assertions read the real output. */
async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const stdout = process.stdout.write.bind(process.stdout)
  const stderr = process.stderr.write.bind(process.stderr)
  process.stdout.write = (c: string | Uint8Array): boolean => (out.push(String(c)), true)
  process.stderr.write = (c: string | Uint8Array): boolean => (err.push(String(c)), true)
  try {
    return { code: await run(args), out: out.join(''), err: err.join('') }
  } finally {
    process.stdout.write = stdout
    process.stderr.write = stderr
  }
}

const seed = async (fixture: { write: (p: string, c: string) => Promise<string> }) => {
  await fixture.write('contentmap.config.ts', CONFIG)
  await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
}

describe('contentmap check', () => {
  fixtureTest('--clean does not delete the output it never writes', async ({ fixture }) => {
    // `check` writes nothing, but `--clean` still removed the output a
    // previous build had produced, leaving a dev server with no modules.
    await seed(fixture)
    const path = `${fixture.dir}/contentmap.config.ts`
    expect((await cli(['build', '--config', path])).code).toBe(0)

    const { code } = await cli(['check', '--clean', '--config', path])

    expect(code).toBe(0)
    await expect(readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).resolves.toContain(
      '"A"'
    )
  })

  fixtureTest('validates and writes absolutely nothing', async ({ fixture }) => {
    // The whole point of `check` is CI validation without artifacts. A single
    // stray file makes it unusable in a pipeline that then diffs the tree.
    await seed(fixture)

    const { code, out } = await cli(['check', '--config', `${fixture.dir}/contentmap.config.ts`])

    expect(code).toBe(0)
    expect(out).toContain('checked')
    const entries = await readdir(fixture.dir)
    expect(entries).not.toContain('.contentmap')
  })

  fixtureTest('exits non-zero on a schema violation', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/bad.md', '---\ntitle: 42\nextra: no\n---\nbody')

    const { code, err } = await cli(['check', '--config', `${fixture.dir}/contentmap.config.ts`])

    expect(code).toBe(1)
    expect(err).toContain('Build failed')
  })

  fixtureTest('leaves an existing build untouched', async ({ fixture }) => {
    // `check` after `build` must not clean, rewrite or invalidate anything.
    await seed(fixture)
    await cli(['build', '--config', `${fixture.dir}/contentmap.config.ts`])
    const before = await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')

    await cli(['check', '--config', `${fixture.dir}/contentmap.config.ts`])

    expect(await readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).toBe(before)
  })
})

describe('the installed CLI', () => {
  // Spawns dist/cli.js, the file `contentmap` runs, so rebuild before
  // trusting this: Node's warning is printed by a real process, not by `run()`.
  const CLI = resolve(import.meta.dirname, '../dist/cli.js')
  const DIST = pathToFileURL(resolve(import.meta.dirname, '../dist/index.js')).href

  fixtureTest(
    'loads a TypeScript config without "type": "module" quietly',
    async ({ fixture }) => {
      // A Next.js app moving from Contentlayer has a package.json with no
      // "type". Node then reparses the .ts config as ESM and prints a
      // MODULE_TYPELESS_PACKAGE_JSON warning on every build, telling the
      // user to change a setting their framework does not want changed.
      await fixture.write('package.json', '{ "name": "app", "private": true }\n')
      await fixture.write(
        'contentmap.config.ts',
        `import { defineConfig, defineCollection } from ${JSON.stringify(DIST)}
const schema = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } }
const posts = defineCollection({ name: 'posts', directory: 'content', include: '**/*.md', schema })
export default defineConfig({ collections: { posts } })
`
      )
      await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')

      const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>(
        (done, fail) => {
          const child = spawn(process.execPath, [CLI, 'build'], { cwd: fixture.dir })
          let stderr = ''
          child.stderr.on('data', chunk => (stderr += String(chunk)))
          child.on('error', fail)
          child.on('close', code => done({ code, stderr }))
        }
      )

      expect(stderr).not.toContain('MODULE_TYPELESS_PACKAGE_JSON')
      expect(code).toBe(0)
      await expect(
        readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')
      ).resolves.toContain('"A"')
    },
    30_000
  )
})

describe('contentmap clean', () => {
  fixtureTest('removes generated output', async ({ fixture }) => {
    await seed(fixture)
    await cli(['build', '--config', `${fixture.dir}/contentmap.config.ts`])

    const { code, out } = await cli(['clean', '--config', `${fixture.dir}/contentmap.config.ts`])

    expect(code).toBe(0)
    expect(out).toContain('removed')
    await expect(readFile(join(fixture.dir, '.contentmap/posts/a.js'), 'utf8')).rejects.toThrow()
  })

  fixtureTest('a second clean has nothing to remove', async ({ fixture }) => {
    // The cache survives a clean and lives inside the output directory, so
    // the directory always existed afterwards and every run said "removed".
    await seed(fixture)
    await cli(['build', '--config', `${fixture.dir}/contentmap.config.ts`])
    await cli(['clean', '--config', `${fixture.dir}/contentmap.config.ts`])

    const { code, out } = await cli(['clean', '--config', `${fixture.dir}/contentmap.config.ts`])

    expect(code).toBe(0)
    expect(out).toContain('nothing to clean')
    expect(out).not.toContain('removed')
  })

  fixtureTest('says so when there is nothing to remove', async ({ fixture }) => {
    await seed(fixture)

    const { code, out } = await cli(['clean', '--config', `${fixture.dir}/contentmap.config.ts`])

    expect(code).toBe(0)
    expect(out).toContain('nothing to clean')
  })

  fixtureTest('keeps the cache, which is not generated output', async ({ fixture }) => {
    await seed(fixture)
    await cli(['build', '--config', `${fixture.dir}/contentmap.config.ts`])
    await expect(
      readFile(join(fixture.dir, '.contentmap/.cache/assets.json'), 'utf8')
    ).resolves.toBeTruthy()

    await cli(['clean', '--config', `${fixture.dir}/contentmap.config.ts`])

    await expect(
      readFile(join(fixture.dir, '.contentmap/.cache/assets.json'), 'utf8')
    ).resolves.toBeTruthy()
  })
})

describe('contentmap init', () => {
  // init scaffolds into the working directory, and takes no flag to change
  // it. Run from the repo, this test once scaffolded the repo itself, and the
  // config and sample it wrote were committed.
  const initIn = async (dir: string) => {
    const cwd = process.cwd()
    process.chdir(dir)
    try {
      return await cli(['init'])
    } finally {
      process.chdir(cwd)
    }
  }

  fixtureTest('scaffolds a project through the CLI', async ({ fixture }) => {
    await fixture.write('package.json', JSON.stringify({ name: 'x', dependencies: {} }))
    // The lockfile decides which commands it prints, whatever runs the tests.
    await fixture.write('package-lock.json', '{}')

    const { code, out } = await initIn(fixture.dir)

    expect(code).toBe(0)
    expect(await fixture.read('contentmap.config.ts')).toContain('defineConfig')
    expect(out).toContain('Install: npm i contentmap zod')
    expect(out).toContain('npx contentmap build')
  })

  fixtureTest("prints the commands of the project's package manager", async ({ fixture }) => {
    await fixture.write('package.json', JSON.stringify({ name: 'x', dependencies: {} }))
    await fixture.write('bun.lock', '{}')

    const { code, out } = await initIn(fixture.dir)

    expect(code).toBe(0)
    expect(out).toContain('Install: bun add contentmap zod')
    expect(out).toContain('bunx --bun contentmap build')
  })
})

describe('argument handling', () => {
  it('rejects an unknown command with the help text', async () => {
    const { code, err } = await cli(['frobnicate'])
    expect(code).toBe(1)
    expect(err).toContain('Unknown command')
    expect(err).toContain('Usage')
  })

  it('rejects an unknown flag rather than ignoring it', async () => {
    // Silently ignoring a typo'd flag is how people end up believing a build
    // ran with settings it never had.
    const { code, err } = await cli(['build', '--nonsense'])
    expect(code).toBe(1)
    expect(err).toContain('Usage')
  })

  it('prints help and exits 0 when asked', async () => {
    const { code, out } = await cli(['--help'])
    expect(code).toBe(0)
    expect(out).toContain('contentmap')
    expect(out).toContain('build')
  })

  it('exits 1 with help when given nothing at all', async () => {
    const { code, out } = await cli([])
    expect(code).toBe(1)
    expect(out).toContain('Usage')
  })
})

describe('failure reporting', () => {
  fixtureTest('fails loudly on a broken config', async ({ fixture }) => {
    // Only the exit code and the presence of a message are asserted here.
    // Under vitest the config is loaded through Vite's transform rather than
    // jiti, so the error text differs from the one a user sees — the shipped
    // wording is covered by `pnpm verify:cli`, which runs the real binary.
    await fixture.write('contentmap.config.ts', 'export default { this is not valid‽ }')

    const { code, err } = await cli(['build', '--config', `${fixture.dir}/contentmap.config.ts`])

    expect(code).toBe(1)
    expect(err.length).toBeGreaterThan(0)
  })

  fixtureTest('reports a config that is missing entirely', async ({ fixture }) => {
    const { code, err } = await cli(['build', '--config', `${fixture.dir}/nope.config.ts`])

    expect(code).toBe(1)
    expect(err.length).toBeGreaterThan(0)
  })

  fixtureTest('--silent still reports failure on stderr', async ({ fixture }) => {
    // Silence is for success. A silent failure is the thing this project exists
    // to make impossible.
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/bad.md', '---\ntitle: 42\n---\nbody')

    const { code, err } = await cli([
      'build',
      '--silent',
      '--config',
      `${fixture.dir}/contentmap.config.ts`
    ])

    expect(code).toBe(1)
    expect(err).toContain('Build failed')
  })

  fixtureTest('reports a credential leak as its own error, not a crash', async ({ fixture }) => {
    // SecretLeakError was missing from the errors the CLI knows as its own,
    // so it was mined for a stack location and printed a code frame out of
    // contentmap's dist bundle.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}
const schema = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } }
const docs = defineCollection({
  name: 'docs', schema,
  loader: http({
    url: 'https://example.invalid/docs', id: (r: { slug: string }) => r.slug,
    headers: () => ({ 'X-Api-Key': 'plain-key-0123456789' }),
    fetch: async () => new Response(JSON.stringify([{ slug: 'a', echo: 'plain-key-0123456789' }]), { status: 200 })
  })
})
export default defineConfig({ collections: { docs } })
`
    )

    const { code, err } = await cli(['build', '--config', `${fixture.dir}/contentmap.config.ts`])

    expect(code).toBe(1)
    expect(err).toContain('Refusing to write a credential into collection "docs", record "a"')
    expect(err).toContain('Move the value into a header function')
    expect(err).not.toMatch(/\|\s+\^|src\/(?:security|builder)|dist\//)
    expect(err).not.toContain('plain-key-0123456789')
  })

  fixtureTest('--silent prints nothing on success', async ({ fixture }) => {
    await seed(fixture)

    const { code, out } = await cli([
      'build',
      '--silent',
      '--config',
      `${fixture.dir}/contentmap.config.ts`
    ])

    expect(code).toBe(0)
    expect(out.trim()).toBe('')
  })
})

describe('--config', () => {
  fixtureTest('says that the file is not there', async ({ fixture }) => {
    // It printed ENOENT, with a code frame of contentmap's own source.
    await fixture.write('app/a.txt', '')
    for (const path of ['missing.config.ts', 'app']) {
      const { code, err } = await cli(['build', '--config', join(fixture.dir, path)])
      expect(code).toBe(1)
      expect(err).toContain(`No contentmap config at ${join(fixture.dir, path)}`)
      expect(err).not.toContain('load.ts')
    }
  })
})

describe('--json', () => {
  fixtureTest('emits a stable, parseable envelope', async ({ fixture }) => {
    await seed(fixture)

    const { out } = await cli([
      'build',
      '--json',
      '--config',
      `${fixture.dir}/contentmap.config.ts`
    ])
    const parsed = JSON.parse(out) as Record<string, unknown>

    expect(parsed['version']).toBe(1)
    expect(parsed['ok']).toBe(true)
    expect(parsed['command']).toBe('build')
    expect(parsed['documents']).toBe(1)
    expect(Array.isArray(parsed['diagnostics'])).toBe(true)
  })

  fixtureTest('reports failures as data, not as a stack', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', CONFIG)
    await fixture.write('content/bad.md', '---\ntitle: 42\n---\nbody')

    const { code, out } = await cli([
      'build',
      '--json',
      '--config',
      `${fixture.dir}/contentmap.config.ts`
    ])
    const parsed = JSON.parse(out) as { ok: boolean; errors: number; diagnostics: unknown[] }

    expect(code).toBe(1)
    expect(parsed.ok).toBe(false)
    expect(parsed.errors).toBeGreaterThan(0)
    // A code frame is an ASCII drawing for humans; it must never land in JSON.
    expect(out).not.toContain('│')
  })

  fixtureTest('stays valid JSON when the config or a transform prints', async ({ fixture }) => {
    // One `console.log` left in a transform, and `check --json > report.json`
    // was no longer JSON.
    await fixture.write(
      'contentmap.config.ts',
      CONFIG.replace(
        "directory: 'content'",
        `directory: 'content',
  transform: doc => { console.log('a log'); process.stdout.write('a write'); return doc }`
      )
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
    const before = globalThis.console

    const args = ['--json', '--config', `${fixture.dir}/contentmap.config.ts`]
    for (const command of ['build', 'check']) {
      const { out, err } = await cli([command, ...args])
      expect(JSON.parse(out)).toMatchObject({ ok: true, command })
      // Moved, not lost.
      expect(err).toContain('a log')
      expect(err).toContain('a write')
    }
    expect(globalThis.console).toBe(before)
  })

  fixtureTest('stays valid JSON when the build fails outright', async ({ fixture }) => {
    // A CI job parsing stdout should not have to special-case a crash.
    await fixture.write('contentmap.config.ts', 'export default { broken‽ }')

    const { code, out, err } = await cli([
      'build',
      '--json',
      '--config',
      `${fixture.dir}/contentmap.config.ts`
    ])

    expect(code).toBe(1)
    // Either valid JSON on stdout, or nothing there and the error on stderr.
    if (out.trim().length > 0) expect(() => JSON.parse(out)).not.toThrow()
    else expect(err.length).toBeGreaterThan(0)
  })
})

describe('the config digest', () => {
  const CLI = resolve(import.meta.dirname, '../dist/cli.js')
  const DIST = pathToFileURL(resolve(import.meta.dirname, '../dist/index.js')).href

  fixtureTest(
    'recomputes ctx.cache() results after the lockfile changes',
    async ({ fixture }) => {
      // The config digest that keys ctx.cache() covered the config and its
      // local imports only, so upgrading a remark plugin kept serving the
      // HTML the old version had cached. Separate processes, as an upgrade
      // is: the lockfile is read once per process.
      await fixture.write(
        'contentmap.config.ts',
        `import { defineConfig, defineCollection } from ${JSON.stringify(DIST)}
import { appendFileSync } from 'node:fs'
const schema = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } }
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md', schema,
  transform: async (doc: Record<string, unknown>, ctx) => ({
    ...doc,
    html: await ctx.cache(ctx.body, () => {
      appendFileSync('calls.txt', 'x')
      return ctx.body.toUpperCase()
    })
  })
})
export default defineConfig({ collections: { posts } })
`
      )
      await fixture.write('content/a.md', '---\ntitle: A\n---\nbody')
      const build = async (): Promise<number> => {
        const code = await new Promise<number | null>((done, fail) => {
          const child = spawn(process.execPath, [CLI, 'build'], { cwd: fixture.dir })
          child.on('error', fail)
          child.on('close', done)
        })
        expect(code).toBe(0)
        return (await readFile(join(fixture.dir, 'calls.txt'), 'utf8')).length
      }

      // No lockfile anywhere is a project like any other.
      expect(await build()).toBe(1)
      expect(await build()).toBe(1)

      await fixture.write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n# remark 1\n")
      expect(await build()).toBe(2)
      expect(await build()).toBe(2)

      await fixture.write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n# remark 2\n")
      expect(await build()).toBe(3)
    },
    60_000
  )
})
