// End-to-end check: a real `vite build` with the plugin, then the same app
// built by the CLI with no plugin at all.
//
// Calling plugin hooks directly proves the hooks; only a real bundler proves
// the plugin.
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { build, createServer } from 'vite'
import { contentmap } from '../packages/vite/src/index.ts'

const root = await mkdtemp(join(process.cwd(), '.vite-e2e-'))
const cwd = process.cwd()
try {
  await mkdir(join(root, 'content'), { recursive: true })
  await writeFile(join(root, 'content/hello.md'), '---\ntitle: Hello From Content\n---\nbody')
  await writeFile(join(root, 'content/second.md'), '---\ntitle: Second Doc\n---\nbody')
  await writeFile(
    join(root, 'contentmap.config.ts'),
    `import { defineConfig, defineCollection } from '${cwd}/packages/contentmap/src/index.ts'\n` +
      `import { z } from 'zod'\n` +
      `const posts = defineCollection({ name: 'posts', directory: 'content', include: '**/*.md', schema: z.object({ title: z.string() }) })\n` +
      `export default defineConfig({ collections: { posts }, afterBuild: ctx => ctx.writeFile('public/titles.json', JSON.stringify(ctx.documents(posts).map(p => p.title))) })\n`
  )
  await writeFile(
    join(root, 'main.js'),
    `import { posts } from 'contentmap/generated'\n` +
      `document.title = posts.select('title').all().map(p => p.title).join(', ')\n`
  )

  const result = await build({
    root,
    logLevel: 'error',
    plugins: [contentmap({ root })],
    build: {
      write: false,
      lib: { entry: join(root, 'main.js'), formats: ['es'], fileName: 'out' },
      rollupOptions: { external: [] }
    }
  })

  const output = Array.isArray(result) ? result[0].output : result.output
  const code = output.map(chunk => chunk.code ?? '').join('\n')

  const ok = code.includes('Hello From Content') && code.includes('Second Doc')
  console.log(
    ok
      ? 'PASS  vite build resolved and bundled the generated content'
      : 'FAIL  content missing from the bundle'
  )
  if (!ok) {
    console.log('--- bundle head ---')
    console.log(code.slice(0, 400))
    process.exitCode = 1
  }

  const files = await readdir(join(root, '.contentmap'))
  console.log(`      generated: ${files.filter(f => f !== '.cache').join(', ')}`)

  // afterBuild runs inside the build, so a real `vite build` has to produce
  // exactly what the CLI's does — not merely something.
  const hook = join(root, 'public/titles.json')
  const viaPlugin = await readFile(hook, 'utf8').catch(() => undefined)
  await rm(join(root, 'public'), { recursive: true, force: true })
  const { createBuilder } = await import(`${cwd}/packages/contentmap/src/index.ts`)
  await createBuilder({ root }).build()
  const viaCli = await readFile(hook, 'utf8').catch(() => undefined)
  if (viaPlugin !== undefined && viaPlugin === viaCli) {
    console.log('PASS  afterBuild wrote the same file under vite build as under the CLI')
  } else {
    console.log('FAIL  afterBuild output differs between vite build and the CLI')
    console.log(`      vite: ${viaPlugin}\n      cli:  ${viaCli}`)
    process.exitCode = 1
  }

  // Drafts follow what Vite is doing, which only a real Vite can say: it sets
  // NODE_ENV itself, and passes a `config` hook the command.
  await writeFile(
    join(root, 'contentmap.config.ts'),
    `import { defineConfig, defineCollection } from '${cwd}/packages/contentmap/src/index.ts'\n` +
      `import { z } from 'zod'\n` +
      `const posts = defineCollection({ directory: 'content', include: '**/*.md', schema: z.object({ title: z.string(), draft: z.boolean().default(false) }), draft: doc => doc.draft })\n` +
      `export default defineConfig({ collections: { posts } })\n`
  )
  await writeFile(
    join(root, 'content/wip.md'),
    '---\ntitle: Work In Progress\ndraft: true\n---\nbody'
  )
  const hasDraft = async () =>
    (await readFile(join(root, '.contentmap/posts/index.js'), 'utf8')).includes('Work In Progress')
  const serve = async nodeEnv => {
    // Vite leaves a NODE_ENV that is already set alone, and the build above
    // set it to production.
    if (nodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = nodeEnv
    const server = await createServer({
      root,
      logLevel: 'error',
      server: { middlewareMode: true, ws: false },
      plugins: [contentmap({ root })]
    })
    const found = await hasDraft()
    return { found, close: () => server.close() }
  }
  const check = (ok, what) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`)
    if (!ok) process.exitCode = 1
  }

  const dev = await serve(undefined)
  check(dev.found, 'a Vite dev server includes drafts')
  // With the server still open, so its build is there to be reused.
  await build({
    root,
    logLevel: 'error',
    plugins: [contentmap({ root })],
    build: { write: false, lib: { entry: join(root, 'main.js'), formats: ['es'], fileName: 'out' } }
  })
  check(!(await hasDraft()), 'vite build leaves drafts out, in the same process too')
  await dev.close()
  // What `astro build` does to sync its content.
  const sync = await serve('production')
  check(!sync.found, 'a Vite server inside a production build leaves drafts out')
  await sync.close()
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
