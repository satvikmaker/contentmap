import { describe, expect, it } from 'vitest'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createBuilder } from '../../contentmap/src/index.ts'
import { detect } from '../src/detect.ts'
import { run } from '../src/run.ts'
import { fixtureTest } from '../../contentmap/test/helpers.ts'

const FIXTURES = resolve(import.meta.dirname, 'fixtures')

const VELITE = `import { defineConfig, defineCollection, s } from 'velite'
const posts = defineCollection({ name: 'Post', pattern: '**/*.md', schema: s.object({ title: s.string() }) })
export default defineConfig({ root: 'content', collections: { posts } })
`
const CONTENTLAYER = `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const Post = defineDocumentType(() => ({ name: 'Post', filePathPattern: '*.md', contentType: 'data', fields: {} }))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`
const CONTENT_COLLECTIONS = `import { defineCollection, defineConfig } from '@content-collections/core'
const posts = defineCollection({ name: 'posts', directory: 'c', include: '*.md', schema: z.object({}) })
export default defineConfig({ collections: [posts] })
`

describe('detect', () => {
  fixtureTest('finds each tool by its config filename', async ({ fixture }) => {
    for (const [file, source, tool] of [
      ['velite.config.ts', VELITE, 'velite'],
      ['velite.config.mts', VELITE, 'velite'],
      ['velite.config.cjs', VELITE, 'velite'],
      ['contentlayer.config.ts', CONTENTLAYER, 'contentlayer2'],
      ['content-collections.ts', CONTENT_COLLECTIONS, 'content-collections']
    ] as const) {
      const dir = join(fixture.dir, file)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, file), source)

      const found = await detect(dir)
      expect(found?.tool, file).toBe(tool)
      expect(found?.path).toBe(join(dir, file))
    }
  })

  fixtureTest('believes the imports over the filename', async ({ fixture }) => {
    // Projects rename things. The import is what the tool itself keys on, so a
    // velite config living in content-collections.ts is still a velite config —
    // and translating it as the wrong tool would silently produce nonsense.
    await fixture.write('content-collections.ts', VELITE)

    const found = await detect(fixture.dir)

    expect(found?.tool).toBe('velite')
  })

  fixtureTest('returns undefined when there is nothing to migrate', async ({ fixture }) => {
    await fixture.write('package.json', '{}')
    expect(await detect(fixture.dir)).toBeUndefined()
  })

  fixtureTest('prefers .ts over a stale .js of the same name', async ({ fixture }) => {
    await fixture.write('velite.config.ts', VELITE)
    await fixture.write('velite.config.js', '// an old build artifact')

    const found = await detect(fixture.dir)

    expect(found?.path.endsWith('.ts')).toBe(true)
  })

  fixtureTest('picks the confirmed one when two configs are present', async ({ fixture }) => {
    // A project part-way through a migration can have both on disk.
    await fixture.write('contentlayer.config.ts', '// leftover, imports nothing')
    await fixture.write('velite.config.ts', VELITE)

    const found = await detect(fixture.dir)

    expect(found?.tool).toBe('velite')
  })

  fixtureTest('reads .mjs configs', async ({ fixture }) => {
    await fixture.write('velite.config.mjs', VELITE)
    expect((await detect(fixture.dir))?.tool).toBe('velite')
  })
})

/** Capture CLI output, so assertions read what a user would see. */
async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const so = process.stdout.write.bind(process.stdout)
  const se = process.stderr.write.bind(process.stderr)
  process.stdout.write = (c: string | Uint8Array): boolean => (out.push(String(c)), true)
  process.stderr.write = (c: string | Uint8Array): boolean => (err.push(String(c)), true)
  try {
    return { code: await run(args), out: out.join(''), err: err.join('') }
  } finally {
    process.stdout.write = so
    process.stderr.write = se
  }
}

describe('migrate cli', () => {
  fixtureTest('writes a config and a report', async ({ fixture }) => {
    await fixture.write('velite.config.ts', VELITE)

    const { code, out } = await cli(['--root', fixture.dir])

    expect(code).toBe(0)
    expect(out).toContain('velite')
    const config = await fixture.read('contentmap.config.ts')
    expect(config).toContain('defineCollection')
    expect(await fixture.read('CONTENTMAP-MIGRATION.md')).toContain('Migrating from velite')
  })

  fixtureTest(
    'names the integration to add, what to remove, and the config to delete',
    async ({ fixture }) => {
      // Migrating a real starter by hand, three things were missing from this
      // output: the adapter to install, the packages that are now dead weight,
      // and the old config — which `next build` type-checks and fails on.
      await fixture.write(
        'contentlayer.config.ts',
        `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const Post = defineDocumentType(() => ({ name: 'Post', filePathPattern: '**/*.md',
  contentType: 'data', fields: { title: { type: 'string', required: true } } }))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`
      )
      await fixture.write(
        'package.json',
        JSON.stringify({
          dependencies: { next: '15.5.12', contentlayer2: '0.5.8', 'next-contentlayer2': '0.5.8' }
        })
      )

      const { out } = await cli(['--root', fixture.dir])

      expect(out).toContain('@contentmap/next')
      expect(out).toContain('npm rm contentlayer2 next-contentlayer2')
      expect(out).toContain('delete contentlayer.config.ts')
    }
  )

  fixtureTest(
    'names the original contentlayer as contentlayer, not the fork',
    async ({ fixture }) => {
      // Both packages share a translator, and the CLI printed the translator's
      // name: "Found a contentlayer2 config" and "Migrating from contentlayer2"
      // for a project that had never installed contentlayer2.
      await cp(join(FIXTURES, 'contentlayer-original'), fixture.dir, { recursive: true })

      const { code, out } = await cli(['--root', fixture.dir])

      expect(code).toBe(0)
      expect(out).toContain('Found a contentlayer config')
      expect(out).not.toContain('contentlayer2')
      const report = await fixture.read('CONTENTMAP-MIGRATION.md')
      expect(report).toContain('# Migrating from contentlayer\n')
    }
  )

  fixtureTest(
    'still names contentlayer2 when that is what the config imports',
    async ({ fixture }) => {
      await fixture.write('contentlayer.config.ts', CONTENTLAYER)

      const { out } = await cli(['--root', fixture.dir])

      expect(out).toContain('Found a contentlayer2 config')
      expect(await fixture.read('CONTENTMAP-MIGRATION.md')).toContain(
        'Migrating from contentlayer2'
      )
    }
  )

  fixtureTest('never modifies the config it read', async ({ fixture }) => {
    await fixture.write('velite.config.ts', VELITE)

    await cli(['--root', fixture.dir])

    expect(await fixture.read('velite.config.ts')).toBe(VELITE)
  })

  fixtureTest('refuses to overwrite an existing config without --force', async ({ fixture }) => {
    await fixture.write('velite.config.ts', VELITE)
    await fixture.write('contentmap.config.ts', '// mine, hand-edited')

    const { code, err } = await cli(['--root', fixture.dir])

    expect(code).toBe(1)
    expect(err).toContain('--force')
    expect(await fixture.read('contentmap.config.ts')).toBe('// mine, hand-edited')
  })

  fixtureTest('replaces it when --force is given', async ({ fixture }) => {
    await fixture.write('velite.config.ts', VELITE)
    await fixture.write('contentmap.config.ts', '// mine')

    const { code } = await cli(['--root', fixture.dir, '--force'])

    expect(code).toBe(0)
    expect(await fixture.read('contentmap.config.ts')).toContain('defineCollection')
  })

  fixtureTest('--dry-run prints the result and writes nothing', async ({ fixture }) => {
    await fixture.write('velite.config.ts', VELITE)

    const { code, out } = await cli(['--root', fixture.dir, '--dry-run'])

    expect(code).toBe(0)
    expect(out).toContain('defineCollection')
    await expect(fixture.read('contentmap.config.ts')).rejects.toThrow()
  })

  fixtureTest('says so when there is nothing to migrate', async ({ fixture }) => {
    await fixture.write('package.json', '{}')

    const { code, err } = await cli(['--root', fixture.dir])

    expect(code).toBe(1)
    expect(err).toContain('No contentlayer, velite or content-collections config')
  })

  fixtureTest('honours -o and --report', async ({ fixture }) => {
    await fixture.write('velite.config.ts', VELITE)

    const { code } = await cli([
      '--root',
      fixture.dir,
      '-o',
      'custom.config.ts',
      '--report',
      'NOTES.md'
    ])

    expect(code).toBe(0)
    expect(await fixture.read('custom.config.ts')).toContain('defineCollection')
    expect(await fixture.read('NOTES.md')).toContain('Migrating')
  })

  fixtureTest('writes to absolute -o and --report paths as given', async ({ fixture }) => {
    // Joined onto the root, `/abs/out.ts` became `<root>/abs/out.ts`: the files
    // landed in a directory nobody asked for, or the write failed outright.
    await fixture.write('project/velite.config.ts', VELITE)
    const out = join(fixture.dir, 'elsewhere', 'contentmap.config.ts')
    const report = join(fixture.dir, 'elsewhere', 'NOTES.md')
    await mkdir(join(fixture.dir, 'elsewhere'), { recursive: true })

    const { code } = await cli([
      '--root',
      join(fixture.dir, 'project'),
      '-o',
      out,
      '--report',
      report
    ])

    expect(code).toBe(0)
    expect(await fixture.read('elsewhere/contentmap.config.ts')).toContain('defineCollection')
    expect(await fixture.read('elsewhere/NOTES.md')).toContain('Migrating')
  })

  fixtureTest(
    'a config written into another directory still finds the content',
    async ({ fixture }) => {
      // Collection directories are relative to the config file. Written to
      // config/, the velite root `content` became config/content, and the
      // build found no documents and passed.
      await fixture.write('project/velite.config.ts', VELITE)
      await fixture.write('project/content/hello.md', '---\ntitle: Hello\n---\n')
      // config/ does not exist yet: the write failed with ENOENT and a stack.

      const { code, out } = await cli([
        '--root',
        join(fixture.dir, 'project'),
        '-o',
        'config/contentmap.config.ts'
      ])
      expect(code).toBe(0)
      expect(out).toContain('npx contentmap build --config config/contentmap.config.ts')
      expect(await fixture.read('project/config/contentmap.config.ts')).toContain("root: '..'")

      const builder = createBuilder({
        root: join(fixture.dir, 'project'),
        config: 'config/contentmap.config.ts'
      })
      try {
        const result = await builder.build()
        expect(result.errors).toBe(0)
        expect(builder.documentsOf('posts')).toHaveLength(1)
      } finally {
        await builder.close()
      }
    }
  )

  fixtureTest('never writes over the original config', async ({ fixture }) => {
    // The report path was not checked at all: `--report velite.config.ts`
    // replaced the original with the notes, which then said the original
    // was not modified.
    await fixture.write('velite.config.ts', VELITE)
    for (const args of [
      ['--report', 'velite.config.ts'],
      ['-o', 'velite.config.ts', '--force']
    ]) {
      const { code, err } = await cli(['--root', fixture.dir, ...args])
      expect(code, args.join(' ')).toBe(1)
      expect(err).toContain('original config')
      expect(await fixture.read('velite.config.ts')).toBe(VELITE)
    }
    const { code } = await cli(['--root', fixture.dir, '-o', 'same.ts', '--report', 'same.ts'])
    expect(code).toBe(1)
  })

  fixtureTest('refuses to put the report over a file that is not one', async ({ fixture }) => {
    await fixture.write('velite.config.ts', VELITE)
    await fixture.write('NOTES.md', '# My notes\n')

    const { code, err } = await cli(['--root', fixture.dir, '--report', 'NOTES.md'])
    expect(code).toBe(1)
    expect(err).toContain('NOTES.md already exists')
    expect(await fixture.read('NOTES.md')).toBe('# My notes\n')
    // Refused before anything was written, the config included.
    await expect(fixture.read('contentmap.config.ts')).rejects.toThrow()

    // A report from the last run is not in the way of the next.
    expect((await cli(['--root', fixture.dir])).code).toBe(0)
    expect((await cli(['--root', fixture.dir, '-o', 'other.config.ts'])).code).toBe(0)
    expect((await cli(['--root', fixture.dir, '--report', 'NOTES.md', '--force'])).code).toBe(0)
    expect(await fixture.read('NOTES.md')).toContain('# Migrating from velite')
  })

  fixtureTest('finishes whatever package.json holds', async ({ fixture }) => {
    // Read last, to word the install line. One that did not parse ended the
    // run in a stack trace, with the config already written.
    await fixture.write('velite.config.ts', VELITE)
    const manifest = JSON.stringify({ dependencies: { velite: '1', next: '16' } })

    await fixture.write('package.json', `\uFEFF${manifest}`)
    const marked = await cli(['--root', fixture.dir])
    expect(marked.code).toBe(0)
    expect(marked.out).toContain('npm rm velite')

    await fixture.write('package.json', '{ "dependencies": {')
    const broken = await cli(['--root', fixture.dir, '--force'])
    expect(broken.code).toBe(0)
    expect(broken.out).toContain('npx contentmap build')
  })

  fixtureTest('rejects an unknown flag rather than ignoring it', async ({ fixture }) => {
    const { code, err } = await cli(['--root', fixture.dir, '--nonsense'])
    expect(code).toBe(1)
    expect(err).toContain('Usage')
  })

  it('prints help on request', async () => {
    const { code, out } = await cli(['--help'])
    expect(code).toBe(0)
    expect(out).toContain('contentmap-migrate')
  })
})
