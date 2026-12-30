import { describe, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseJSONC, type JSONCParseError } from 'confbox'
import { init } from '../src/cli/init.ts'
import { fixtureTest } from './helpers.ts'

describe('init', () => {
  fixtureTest('scaffolds a project and registers the path alias', async ({ fixture }) => {
    // Editing tsconfig by hand is the step people most often miss, and every
    // bundler here resolves generated output through it.
    await fixture.write(
      'package.json',
      JSON.stringify({ name: 'x', dependencies: { next: '^16' } })
    )
    await fixture.write('tsconfig.json', '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n')

    const result = await init({ root: fixture.dir })

    expect(result.detected).toBe('Next.js')
    expect(result.created).toContain('contentmap.config.ts')
    expect(result.updated).toContain('tsconfig.json')
    expect(result.updated).toContain('.gitignore')

    const tsconfig = await readFile(join(fixture.dir, 'tsconfig.json'), 'utf8')
    expect(tsconfig).toContain('"contentmap/generated": ["./.contentmap"]')
    // Rewritten textually, so a hand-maintained tsconfig keeps its formatting.
    expect(tsconfig).toContain('"strict": true')

    expect(await readFile(join(fixture.dir, '.gitignore'), 'utf8')).toContain('.contentmap')
  })

  fixtureTest('never overwrites without being asked', async ({ fixture }) => {
    // A config file is something people edit; replacing one silently is worse
    // than doing nothing.
    await fixture.write('contentmap.config.ts', '// mine\n')
    const result = await init({ root: fixture.dir })
    expect(result.skipped).toContain('contentmap.config.ts')
    expect(await readFile(join(fixture.dir, 'contentmap.config.ts'), 'utf8')).toBe('// mine\n')

    const forced = await init({ root: fixture.dir, force: true })
    expect(forced.created).toContain('contentmap.config.ts')
    expect(await readFile(join(fixture.dir, 'contentmap.config.ts'), 'utf8')).toContain(
      'defineConfig'
    )
  })

  fixtureTest('sees a config under any name a build takes', async ({ fixture }) => {
    // A `.ts` was written beside it, and a build takes the `.ts` first.
    await fixture.write('contentmap.config.mjs', '// mine\n')
    const result = await init({ root: fixture.dir })
    expect(result.skipped).toContain('contentmap.config.mjs')
    expect((await readdir(fixture.dir)).filter(f => f.startsWith('contentmap.config'))).toEqual([
      'contentmap.config.mjs'
    ])
  })

  fixtureTest(
    'knows the output directory is ignored however it is written',
    async ({ fixture }) => {
      for (const line of ['.contentmap', '.contentmap/', '/.contentmap', '/.contentmap/']) {
        await fixture.write('.gitignore', `node_modules\n${line}\n`)
        expect((await init({ root: fixture.dir })).updated).not.toContain('.gitignore')
      }
    }
  )

  fixtureTest('does not replace the paths a tsconfig inherits', async ({ fixture }) => {
    // TypeScript takes `paths` from one file, whole. Added to the tsconfig of
    // a SvelteKit project, ours was the only alias left, and `$lib` was gone.
    await fixture.write('package.json', '{"devDependencies":{"@sveltejs/kit":"^2"}}')
    const kit =
      '{\n  "extends": "./.svelte-kit/tsconfig.json",\n  "compilerOptions": { "strict": true }\n}\n'
    await fixture.write('tsconfig.json', kit)
    const svelte = await init({ root: fixture.dir })
    expect(await readFile(join(fixture.dir, 'tsconfig.json'), 'utf8')).toBe(kit)
    expect(svelte.notes.join('\n')).toContain('kit.alias')
    expect(svelte.notes).toHaveLength(1)

    await fixture.write('package.json', '{}')
    await fixture.write(
      'tsconfig.base.json',
      '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }'
    )
    await fixture.write(
      'tsconfig.json',
      '{ "extends": ["./tsconfig.base"], "compilerOptions": {} }'
    )
    const plain = await init({ root: fixture.dir })
    expect(plain.updated).not.toContain('tsconfig.json')
    expect(plain.notes.join('\n')).toContain('inherits its "paths"')

    // Extending one without any is no reason to ask.
    await fixture.write('tsconfig.base.json', '{ "compilerOptions": { "strict": true } }')
    expect((await init({ root: fixture.dir })).updated).toContain('tsconfig.json')
    const written = await readFile(join(fixture.dir, 'tsconfig.json'), 'utf8')
    expect(JSON.parse(written)).toHaveProperty('compilerOptions.paths')
  })

  fixtureTest('writes the alias from the baseUrl of a tsconfig', async ({ fixture }) => {
    // Where TypeScript reads it from. "./.contentmap" was `src/.contentmap`.
    for (const [options, target] of [
      ['"baseUrl": "./src", "paths": { "@/*": ["./*"] }', '../.contentmap'],
      ['"baseUrl": "src/app"', '../../.contentmap'],
      ['"baseUrl": "."', './.contentmap'],
      ['"strict": true', './.contentmap']
    ]) {
      await fixture.write('tsconfig.json', `{ "compilerOptions": { ${options} } }`)
      await init({ root: fixture.dir })
      const text = await readFile(join(fixture.dir, 'tsconfig.json'), 'utf8')
      expect(JSON.parse(text).compilerOptions.paths['contentmap/generated']).toEqual([target])
    }
  })

  fixtureTest('leaves the comments of a tsconfig alone', async ({ fixture }) => {
    // As `tsc --init` writes it. The alias went into the commented `paths`, on
    // a line of its own, and the file was no longer JSON.
    await fixture.write(
      'tsconfig.json',
      `{
  "compilerOptions": {
    /* Modules */
    // "paths": {},                /* Specify a set of entries. */
    "module": "esnext",            // "compilerOptions": {
    "baseUrl": "."
  }
}
`
    )
    const { updated } = await init({ root: fixture.dir })
    expect(updated).toContain('tsconfig.json')
    const text = await readFile(join(fixture.dir, 'tsconfig.json'), 'utf8')
    const errors: JSONCParseError[] = []
    expect(parseJSONC(text, { errors })).toEqual({
      compilerOptions: {
        paths: { 'contentmap/generated': ['./.contentmap'] },
        module: 'esnext',
        baseUrl: '.'
      }
    })
    expect(errors).toEqual([])
    expect(text).toContain('    // "paths": {},                /* Specify a set of entries. */\n')
  })

  fixtureTest('is idempotent', async ({ fixture }) => {
    await fixture.write('package.json', '{"name":"x"}')
    await fixture.write('tsconfig.json', '{"compilerOptions":{}}')
    await init({ root: fixture.dir })
    const before = await readFile(join(fixture.dir, 'tsconfig.json'), 'utf8')
    const second = await init({ root: fixture.dir })
    expect(second.updated).not.toContain('tsconfig.json')
    expect(await readFile(join(fixture.dir, 'tsconfig.json'), 'utf8')).toBe(before)
    // The alias is already there, so asking for it again reads as a failure.
    expect(second.notes.join('\n')).not.toContain('compilerOptions.paths')
  })

  fixtureTest('still asks for the alias when there is no tsconfig', async ({ fixture }) => {
    await fixture.write('package.json', '{"name":"x"}')
    const result = await init({ root: fixture.dir })
    // In the place the runtime running init reads it from: CI runs this suite
    // on Deno too, where tsconfig paths are ignored.
    expect(result.notes.join('\n')).toContain(
      process.versions['deno'] === undefined ? 'compilerOptions.paths' : '"imports" in deno.json'
    )
  })

  describe('a Deno project', () => {
    // Deno reads no tsconfig paths, so the alias goes in its import map, which
    // both the runtime and `deno check` use.
    fixtureTest('gets the alias in the imports of its deno.json', async ({ fixture }) => {
      await fixture.write(
        'deno.json',
        '{\n  "imports": {\n    "@std/path": "jsr:@std/path@^1"\n  }\n}\n'
      )
      const result = await init({ root: fixture.dir })

      expect(result.updated).toContain('deno.json')
      const text = await readFile(join(fixture.dir, 'deno.json'), 'utf8')
      expect(JSON.parse(text)).toEqual({
        imports: {
          'contentmap/generated': './.contentmap/index.js',
          '@std/path': 'jsr:@std/path@^1'
        }
      })
      expect(result.notes.join('\n')).not.toContain('compilerOptions.paths')
    })

    fixtureTest('gets an imports field when it has none, still valid JSON', async ({ fixture }) => {
      await fixture.write('deno.json', '{ "tasks": { "dev": "deno run -A main.ts" } }\n')
      await init({ root: fixture.dir })
      expect(JSON.parse(await readFile(join(fixture.dir, 'deno.json'), 'utf8'))).toEqual({
        imports: { 'contentmap/generated': './.contentmap/index.js' },
        tasks: { dev: 'deno run -A main.ts' }
      })
    })

    fixtureTest('an empty deno.json and an empty imports stay valid JSON', async ({ fixture }) => {
      await fixture.write('deno.json', '{}')
      await init({ root: fixture.dir })
      expect(JSON.parse(await readFile(join(fixture.dir, 'deno.json'), 'utf8'))).toEqual({
        imports: { 'contentmap/generated': './.contentmap/index.js' }
      })

      await fixture.write('deno.json', '{ "imports": {} }')
      await init({ root: fixture.dir })
      expect(JSON.parse(await readFile(join(fixture.dir, 'deno.json'), 'utf8'))).toEqual({
        imports: { 'contentmap/generated': './.contentmap/index.js' }
      })
    })

    fixtureTest('keeps the comments of a deno.jsonc, and is idempotent', async ({ fixture }) => {
      await fixture.write('deno.jsonc', '{\n  // mine\n  "imports": {}\n}\n')
      await init({ root: fixture.dir })
      const once = await readFile(join(fixture.dir, 'deno.jsonc'), 'utf8')
      expect(once).toContain('// mine')
      expect(once).toContain('"contentmap/generated": "./.contentmap/index.js"')

      const second = await init({ root: fixture.dir })
      expect(second.updated).not.toContain('deno.jsonc')
      expect(await readFile(join(fixture.dir, 'deno.jsonc'), 'utf8')).toBe(once)
    })

    fixtureTest(
      'with no package.json, reads its dependencies from deno.json',
      async ({ fixture }) => {
        // `deno add npm:astro npm:contentmap` writes these, and nothing else.
        await fixture.write(
          'deno.json',
          JSON.stringify({ imports: { astro: 'npm:astro@^5', contentmap: 'npm:contentmap@^1' } })
        )
        const result = await init({ root: fixture.dir })
        expect(result.detected).toBe('Astro')
        expect(result.install).toEqual(['zod', '@contentmap/astro'])
      }
    )

    fixtureTest('is not given a deno.json it did not have', async ({ fixture }) => {
      await fixture.write('package.json', '{"name":"x"}')
      await init({ root: fixture.dir })
      await expect(readFile(join(fixture.dir, 'deno.json'), 'utf8')).rejects.toThrow()
    })
  })

  fixtureTest('the scaffolded project builds', async ({ fixture }) => {
    await fixture.write('package.json', '{"name":"x"}')
    await init({ root: fixture.dir })

    const { createBuilder } = await import('../src/builder.ts')
    // The generated config imports 'contentmap' by name, which a temp fixture
    // cannot resolve; point it at the source instead.
    const config = await readFile(join(fixture.dir, 'contentmap.config.ts'), 'utf8')
    const { pathToFileURL } = await import('node:url')
    const { resolve } = await import('node:path')
    await fixture.write(
      'contentmap.config.ts',
      config.replace(
        "from 'contentmap'",
        `from ${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href)}`
      )
    )

    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    expect(result.documents).toBe(1)
  })
})
