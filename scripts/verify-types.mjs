// Type-check a user-shaped project against the BUILT package.
//
// Our own type tests import `../src/*.ts`, and a user imports the emitted
// `.d.ts`. That gap is not academic: two bugs shipped through it, and both
// were found by `next build` type-checking a real project rather than by any
// test here.
//
//  - `transform` declared as a property with a function type is contravariant
//    under strictFunctionTypes, so a concrete collection stopped being
//    assignable to the erased CollectionDefinition. Every user with a
//    transform got an error inside their own config file.
//  - `sortBy` constrained to the projection rather than the index forbade
//    `select('title').sortBy('date')`, which the runtime does correctly.
//
// Runs tsc against the tsconfig Next generates, because that is the strictest
// configuration a mainstream framework imposes by default.
//
// Usage: node scripts/verify-types.mjs [path/to/node_modules/typescript]
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const repo = resolve(import.meta.dirname, '..')
/** Ours, or the one named: verify-majors.mjs runs this with TypeScript 6 and 7. */
const tscBin = join(resolve(process.argv[2] ?? join(repo, 'node_modules/typescript')), 'bin/tsc')
const root = await mkdtemp(join(repo, '.types-'))

try {
  await mkdir(join(root, 'node_modules'), { recursive: true })
  await mkdir(join(root, 'content/posts'), { recursive: true })
  await symlink(join(repo, 'packages/contentmap'), join(root, 'node_modules/contentmap'), 'dir')
  await symlink(join(repo, 'node_modules/zod'), join(root, 'node_modules/zod'), 'dir')

  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          lib: ['dom', 'esnext'],
          strict: true,
          noEmit: true,
          module: 'esnext',
          moduleResolution: 'bundler',
          esModuleInterop: true,
          skipLibCheck: true,
          types: [],
          paths: { 'contentmap/generated': ['./.contentmap'] }
        },
        include: ['**/*.ts']
      },
      null,
      2
    )
  )

  // Exactly what `contentmap init` writes, including the transform.
  await writeFile(
    join(root, 'contentmap.config.ts'),
    `import { defineCollection, defineConfig } from 'contentmap'\n` +
      `import { z } from 'zod'\n\n` +
      `const posts = defineCollection({\n` +
      `  name: 'posts',\n` +
      `  directory: 'content/posts',\n` +
      `  include: '**/*.md',\n` +
      `  schema: z.object({ title: z.string(), date: z.coerce.date(), content: z.string() }),\n` +
      `  transform: (doc, ctx) => ({ ...doc, slug: ctx.meta.slug })\n` +
      `})\n\n` +
      `export default defineConfig({ collections: { posts } })\n`
  )

  await writeFile(
    join(root, 'content/posts/first.md'),
    '---\ntitle: First\ndate: 2026-02-01\n---\n\nBody.\n'
  )

  const cli = join(repo, 'packages/contentmap/dist/cli.js')
  const built = spawnSync(process.execPath, [cli, 'build'], { cwd: root, encoding: 'utf8' })
  if (built.status !== 0) {
    console.log('FAIL  the fixture did not build')
    console.log(built.stdout, built.stderr)
    process.exitCode = 1
  }

  await writeFile(
    join(root, 'consumer.ts'),
    `import { posts } from 'contentmap/generated'\n\n` +
      `// Select what you render, sort and filter by something you did not.\n` +
      `export const cards = posts.select('title', 'slug').sortBy('date', 'desc').limit(5).all()\n` +
      `export const recent = posts.select('title').where({ slug: 'first' }).all()\n` +
      `export const byDate = posts.select('title').groupBy('date')\n` +
      `export const titles: string[] = cards.map(c => c.title)\n`
  )

  const tsc = spawnSync(process.execPath, [tscBin, '--noEmit', '-p', join(root, 'tsconfig.json')], {
    encoding: 'utf8'
  })

  if (tsc.status === 0) {
    console.log('PASS  a user-shaped project type-checks against the built package')
  } else {
    console.log('FAIL  a user project would not compile')
    console.log(tsc.stdout.trim())
    process.exitCode = 1
  }

  // Guard rails need proving too. A config option that does not exist used to
  // compile, be ignored, and fail at runtime with something unrelated — which
  // is how `renderers` reached three of our own READMEs. Each case below must
  // NOT compile.
  const mustFail = [
    [
      'an option that does not exist',
      `import { defineCollection, defineConfig } from 'contentmap'\n` +
        `import { z } from 'zod'\n` +
        `const posts = defineCollection({ directory: 'content/posts', include: '**/*.md', schema: z.object({ title: z.string() }) })\n` +
        `export default defineConfig({ collections: { posts }, renderers: [] })\n`
    ],
    [
      'a misspelled collection option',
      `import { defineCollection, defineConfig } from 'contentmap'\n` +
        `import { z } from 'zod'\n` +
        `const posts = defineCollection({ directory: 'content/posts', includ: '**/*.md', schema: z.object({ title: z.string() }) })\n` +
        `export default defineConfig({ collections: { posts } })\n`
    ]
  ]

  for (const [label, code] of mustFail) {
    const file = join(root, 'negative.ts')
    await writeFile(file, code)
    const run = spawnSync(
      process.execPath,
      [tscBin, '--noEmit', '-p', join(root, 'tsconfig.json')],
      { encoding: 'utf8' }
    )
    if (run.status !== 0) {
      console.log(`PASS  rejected at compile time: ${label}`)
    } else {
      console.log(`FAIL  compiled but should not have: ${label}`)
      process.exitCode = 1
    }
    await rm(file, { force: true })
  }

  // Collection options the init config above does not use, read back through
  // the generated `.d.ts`. That is where these bugs were, and the type tests
  // under packages/contentmap/test import `../src` and never see emission.
  // Every line of the consumer is an assertion. A wrong type fails it, and a
  // type that is too loose leaves an `@ts-expect-error` unused, which tsc
  // also reports as an error. Each negative line sits beside a positive one on
  // the same export, so it cannot pass just because the export is missing.
  const options = join(root, 'options')
  await mkdir(join(options, 'content/posts'), { recursive: true })
  await writeFile(
    join(options, 'tsconfig.json'),
    JSON.stringify({ extends: '../tsconfig.json', include: [], files: ['consumer.ts'] })
  )
  await writeFile(
    join(options, 'content/posts/first.md'),
    '---\ntitle: First\ntag: news\n---\n\nBody.\n'
  )
  const schema = `z.object({ title: z.string(), tag: z.string(), content: z.string() })`
  const files = `directory: 'content/posts', include: '**/*.md'`
  await writeFile(
    join(options, 'contentmap.config.ts'),
    `import { defineCollection, defineConfig } from 'contentmap'\n` +
      `import { z } from 'zod'\n\n` +
      `const posts = defineCollection({ name: 'articles', ${files}, schema: ${schema} })\n` +
      `const cards = defineCollection({ ${files}, schema: ${schema}, index: ['title'] })\n` +
      `const bare = defineCollection({ ${files}, schema: ${schema}, index: [] })\n` +
      `const notes = defineCollection({ ${files}, schema: ${schema}, heavy: ['tag'] })\n` +
      `const inlined = defineCollection({ ${files}, schema: ${schema}, index: ['title'], format: 'bundle' })\n\n` +
      `export default defineConfig({ collections: { blog: posts, cards, bare, notes, inlined } })\n`
  )
  await writeFile(
    join(options, 'consumer.ts'),
    `import { defineCollection, type AnyDocument, type DocumentOf, type Query } from 'contentmap'\n` +
      `import { z } from 'zod'\n` +
      `import { articles, bare, cards, inlined, notes } from './.contentmap/index.js'\n` +
      `import type { Article, Inlined, InlinedIndex, NoteIndex } from './.contentmap/index.js'\n\n` +
      `type IsNever<T> = [T] extends [never] ? true : false\n\n` +
      `// A name that differs from the config key: the types were all \`never\`.\n` +
      `export const notNever: IsNever<Article> = false\n` +
      `export const title: string = articles.all()[0]!.title\n\n` +
      `// A custom \`index\` or \`heavy\` was ignored, and the index typed as the default.\n` +
      `export const cardTitle: string = cards.all()[0]!.title\n` +
      `// @ts-expect-error tag is not in the index\n` +
      `cards.where({ tag: 'news' })\n` +
      `export const bareId: string = bare.all()[0]!._meta.id\n` +
      `// @ts-expect-error an empty index carries identity only\n` +
      `bare.all()[0]!.title\n` +
      `export const noteContent: string = notes.all()[0]!.content\n` +
      `// @ts-expect-error tag is heavy\n` +
      `notes.all()[0]!.tag\n\n` +
      `// \`_meta\` claimed the full DocumentMeta on rows and documents alike.\n` +
      `export const rowPath: string = notes.all()[0]!._meta.path\n` +
      `// @ts-expect-error an index row carries id, path, slug and filePath only\n` +
      `notes.all()[0]!._meta.fileName\n` +
      `export const fileName = notes.load('first').then(doc => doc._meta.fileName)\n` +
      `// @ts-expect-error digest is build-internal and never emitted\n` +
      `notes.load('first').then(doc => doc._meta.digest)\n` +
      `// A row still fits the generated index type.\n` +
      `export const asIndex: NoteIndex = notes.all()[0]!\n` +
      `// groupBy keys are values from the index row, \`_meta\` included.\n` +
      `export const groupPath: string = [...notes.groupBy('_meta').keys()][0]!.path\n` +
      `// @ts-expect-error an index row carries id, path, slug and filePath only\n` +
      `export const groupFile: string = [...notes.groupBy('_meta').keys()][0]!.fileName\n\n` +
      `// \`bundle\` writes whole documents into the index, beside modules collections\n` +
      `// in the same config. A row is the document: all of \`_meta\`, every field.\n` +
      `export const inlinedFile: string = inlined.all()[0]!._meta.fileName\n` +
      `export const inlinedTag: string = inlined.all()[0]!.tag\n` +
      `export const inlinedContent: string = inlined.where({ tag: 'news' }).first()!.content\n` +
      `export const inlinedRow: InlinedIndex = inlined.all()[0]!\n` +
      `// @ts-expect-error digest is build-internal and never emitted\n` +
      `inlined.all()[0]!._meta.digest\n` +
      `// The two-argument Query type a 1.2 project wrote for a helper still fits it.\n` +
      `const recent = (q: Query<Inlined, keyof InlinedIndex>) => q.sortBy('title').limit(3).ids()\n` +
      `export const recentIds: string[] = recent(inlined)\n\n` +
      `// What afterBuild's documents() and a transform's resolve() hand over:\n` +
      `// \`digest\` is stripped from those too.\n` +
      `const people = defineCollection({ ${files}, schema: z.object({ name: z.string() }) })\n` +
      `export const personPath = (p: DocumentOf<typeof people>): string => p._meta.fileName\n` +
      `// @ts-expect-error digest is stripped before a document is handed over\n` +
      `export const personDigest = (p: DocumentOf<typeof people>): string => p._meta.digest\n` +
      `export const anyPath = (d: AnyDocument): string => d._meta.path\n` +
      `// @ts-expect-error digest is stripped before a document is handed over\n` +
      `export const anyDigest = (d: AnyDocument): string => d._meta.digest\n`
  )
  const optionsBuilt = spawnSync(process.execPath, [cli, 'build'], {
    cwd: options,
    encoding: 'utf8'
  })
  const optionsTsc = spawnSync(
    process.execPath,
    [tscBin, '--noEmit', '-p', join(options, 'tsconfig.json')],
    { encoding: 'utf8' }
  )
  if (optionsBuilt.status !== 0) {
    console.log('FAIL  the collection-options fixture did not build')
    console.log(optionsBuilt.stdout, optionsBuilt.stderr)
    process.exitCode = 1
  } else if (optionsTsc.status === 0) {
    console.log(
      'PASS  generated and exported types follow the config key, `index`, `heavy`, `format` and what `_meta` holds'
    )
  } else {
    console.log('FAIL  generated types do not match the collection options')
    console.log(optionsTsc.stdout.trim())
    process.exitCode = 1
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
