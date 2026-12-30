// Type-check the config examples in the READMEs against the built package.
//
// `renderers: [markdown()]` was documented in three places and the option is
// called `renderer`. Anyone following those READMEs got "No renderer
// configured" from a copy-paste of our own docs. Documentation that asserts an
// API is a test nobody runs — unless something runs it.
import { mkdtemp, mkdir, rm, writeFile, readFile, symlink } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { existsSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const repo = resolve(import.meta.dirname, '..')

const DOCS = [
  'README.md',
  ...releaseNotes(),
  ...websiteDocs(),
  'packages/markdown/README.md',
  'packages/unified/README.md',
  'packages/image/README.md',
  'packages/vite/README.md',
  'packages/next/README.md',
  'packages/nuxt/README.md',
  'packages/astro/README.md',
  'packages/webpack/README.md',
  'packages/mdx/README.md',
  'packages/shiki/README.md',
  'packages/migrate/README.md',
  'packages/search/README.md',
  'packages/feed/README.md',
  'packages/language-server/README.md',
  'packages/git/README.md'
]

/** Hand-written release notes; the GitHub releases are published from these. */
function releaseNotes() {
  const dir = join(repo, '.github/release-notes')
  return readdirSync(dir)
    .filter(f => /^\d+\.\d+\.\d+.*\.md$/.test(f))
    .map(f => `.github/release-notes/${f}`)
}

/** Every page of the documentation site. */
function websiteDocs() {
  const dir = join(repo, 'website/src/content/docs')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter(f => /\.mdx?$/.test(f))
    .map(f => `website/src/content/docs/${f.split(sep).join('/')}`)
}

/**
 * ```ts blocks that define a contentmap config.
 *
 * A fence may carry a title or line highlights (```ts title="contentmap.config.ts" {3}),
 * and may be indented inside a list or a <Steps> block. Matching only a bare
 * ```ts once skipped 31 of the website's 43 config examples while printing PASS.
 */
function configBlocks(markdown) {
  const out = []
  const fence = /^([ \t]*)```(?:ts|typescript)(?:[ \t][^\n]*)?\n([\s\S]*?)^\1```/gm
  let m
  while ((m = fence.exec(markdown)) !== null) {
    const indent = m[1]
    const code = m[2]
      .split('\n')
      .map(line => (line.startsWith(indent) ? line.slice(indent.length) : line))
      .join('\n')
    if (code.includes('defineConfig(') && code.includes("from 'contentmap'")) out.push(code)
  }
  return out
}

let failures = 0
const root = await mkdtemp(join(repo, '.docs-'))
try {
  await mkdir(join(root, 'node_modules'), { recursive: true })
  await symlink(join(repo, 'packages/contentmap'), join(root, 'node_modules/contentmap'), 'dir')
  await symlink(join(repo, 'node_modules/zod'), join(root, 'node_modules/zod'), 'dir')
  for (const pkg of ['markdown', 'unified', 'image', 'mdx', 'shiki', 'search', 'feed', 'git']) {
    await mkdir(join(root, 'node_modules/@contentmap'), { recursive: true }).catch(() => {})
    await symlink(
      join(repo, 'packages', pkg),
      join(root, `node_modules/@contentmap/${pkg}`),
      'dir'
    ).catch(() => {})
  }
  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        // Without the DOM and Node globals, a type in our declarations that
        // names Response or URL resolves to an error type, which skipLibCheck
        // hides and which then accepts anything.
        lib: ['esnext', 'dom'],
        strict: true,
        noEmit: true,
        module: 'esnext',
        moduleResolution: 'bundler',
        skipLibCheck: true,
        types: ['node']
      },
      include: ['**/*.ts']
    })
  )

  // Doc examples import plugins from the wider ecosystem. Whether a given one
  // is installed here is not the question; whether OUR options accept it is.
  //
  // So a rehype or remark plugin is typed as a real one, not as `any`: the
  // `any` shim let `UnifiedPlugin` reject every typed rehype plugin, the
  // README's own example included, while this check passed. rehype-slug and
  // remark-gfm are @contentmap/unified's own dependencies, with the published
  // types, and stand in for any `rehype-*` or `remark-*` that does not
  // resolve; ones that do resolve keep their own types.
  for (const plugin of ['rehype-slug', 'remark-gfm']) {
    await symlink(
      join(repo, 'packages/unified/node_modules', plugin),
      join(root, 'node_modules', plugin),
      'dir'
    )
  }
  // The rest are typed loosely, as `any`: docs import them for context, and
  // their own types are not what an example is checking.
  await writeFile(
    join(root, 'shims.d.ts'),
    [
      "declare module 'rehype-*' { const plugin: typeof import('rehype-slug').default; export default plugin }",
      "declare module 'remark-*' { const plugin: typeof import('remark-gfm').default; export default plugin }",
      "declare module 'astro:content'",
      "declare module 'velite'",
      "declare module 'fumadocs-core/*'",
      "declare module '@markdoc/markdoc'",
      ''
    ].join('\n')
  )

  let n = 0
  for (const doc of DOCS) {
    const source = await readFile(join(repo, doc), 'utf8').catch(() => undefined)
    if (source === undefined) continue
    for (const [i, code] of configBlocks(source).entries()) {
      const name = `${doc.replace(/[^A-Za-z0-9]+/g, '_')}-${i}.ts`
      await writeFile(join(root, name), code)
      n++
    }
  }

  if (n === 0) {
    console.log('FAIL  no config examples found — the extractor is broken, not the docs')
    failures++
  } else {
    const tsc = spawnSync(
      process.execPath,
      [
        join(repo, 'node_modules/typescript/bin/tsc'),
        '--noEmit',
        '-p',
        join(root, 'tsconfig.json')
      ],
      { encoding: 'utf8' }
    )
    if (tsc.status === 0) {
      console.log(
        `PASS  ${n} config example(s) in the READMEs and docs type-check against the built package`
      )
    } else {
      failures++
      console.log('FAIL  a documented config does not compile')
      console.log(tsc.stdout.trim())
    }
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}

// The README also names APIs in prose and in example chains, and both drift as
// readily as a config block. `renderers` vs `renderer` was caught by
// type-checking the examples; nothing checked the sentence listing every
// context method, nor the query chain in the quickstart.
{
  const readme = await readFile(join(repo, 'README.md'), 'utf8')
  const types = await readFile(join(repo, 'packages/contentmap/src/types.ts'), 'utf8')
  const runtime = await readFile(join(repo, 'packages/contentmap/src/runtime/index.ts'), 'utf8')

  // "Inside `transform`, `ctx` gives you: `meta`, `body`, `markdown()`, …"
  const sentence = readme.slice(readme.indexOf('### Transform context'))
  const listed = sentence.slice(0, sentence.indexOf('\n\n', sentence.indexOf('gives you')))
  const claimed = [...listed.matchAll(/`([a-z][A-Za-z]*)\(\)`|`([a-z][A-Za-z]*)`/g)]
    .map(m => m[1] ?? m[2])
    .filter(name => name !== 'ctx' && name !== 'transform')

  const ctxBody = types.slice(types.indexOf('export interface TransformContext'))
  const ctx = ctxBody.slice(0, ctxBody.indexOf('\n}'))
  const missingCtx = [...new Set(claimed)].filter(
    name => !new RegExp(`\\b${name}[?]?[(<:]`).test(ctx)
  )
  if (claimed.length === 0) {
    failures++
    console.log('FAIL  could not read the context-method sentence; this check is stale')
  } else if (missingCtx.length === 0) {
    console.log(`PASS  every context member the README names exists (${claimed.length} checked)`)
  } else {
    failures++
    console.log(`FAIL  README names context members that do not exist: ${missingCtx.join(', ')}`)
  }

  // Every `.method(` used in a documented query chain has to be on Query.
  const chains = [...readme.matchAll(/```(?:ts|typescript)\n([\s\S]*?)```/g)]
    .map(m => m[1])
    .filter(code => code.includes('contentmap/generated'))
    .join('\n')
  const used = [...new Set([...chains.matchAll(/\.([a-z][A-Za-z]*)\(/g)].map(m => m[1]))]
  const queryBody = runtime.slice(runtime.indexOf('export interface Query'))
  const query = queryBody.slice(0, queryBody.indexOf('\n}'))
  const missingQuery = used.filter(
    name => !new RegExp(`\\b${name}[<(]`).test(query) && !['map', 'join', 'filter'].includes(name)
  )
  if (used.length === 0) {
    failures++
    console.log('FAIL  no documented query chain found; this check is stale')
  } else if (missingQuery.length === 0) {
    console.log(`PASS  every query method the README uses exists (${used.length} checked)`)
  } else {
    failures++
    console.log(`FAIL  README uses query methods that do not exist: ${missingQuery.join(', ')}`)
  }
}

process.exitCode = failures === 0 ? 0 : 1
