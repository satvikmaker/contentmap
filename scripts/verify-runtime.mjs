// contentmap on Bun and Deno, run the way their users run it.
//
// Usage: node scripts/verify-runtime.mjs <bun|deno> [project|frameworks]
//
// `project` checks the packages in a fresh project, `frameworks` builds the
// Vite check and the example applications; with neither, both run.
//
// Node only orchestrates. Every command under test runs on the named runtime:
// the shipped CLI, the builder API, the generated modules and the companion
// packages, in a project outside this repo with its own node_modules.
//
// The test suite cannot be this gate. Vitest's module runner is written for
// Node, and on Bun it drops `export { z }` from zod, which failed 262 tests
// that pass when Bun imports zod itself. A runtime is supported when what its
// users run works, so that is what runs here: every package packed from this
// checkout, as npm would publish it.
//
// npm installs the project for both runtimes. Deno links a `file:` tarball as
// a file instead of unpacking it, so it cannot install a package that has not
// been published. The pnpm layout is covered by the example applications,
// which CI also builds on each runtime.
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const [runtime, part] = process.argv.slice(2)
// `pnpm verify:runtime` leaves this set, and `init` reads it to tell which
// package manager started it: here that has to be the runtime's own.
delete process.env['npm_config_user_agent']
if (
  (runtime !== 'bun' && runtime !== 'deno') ||
  ![undefined, 'project', 'frameworks'].includes(part)
) {
  console.error('usage: node scripts/verify-runtime.mjs <bun|deno> [project|frameworks]')
  process.exit(2)
}

const repo = resolve(import.meta.dirname, '..')
const windows = process.platform === 'win32'

let failures = 0
const check = (label, condition, detail) => {
  if (condition) {
    console.log(`PASS  ${label}`)
    return
  }
  failures++
  console.log(`FAIL  ${label}`)
  if (detail !== undefined) {
    console.log(
      String(detail)
        .trim()
        .split('\n')
        .slice(-40)
        .map(line => `      ${line}`)
        .join('\n')
    )
  }
}

/**
 * How a user of each runtime starts a file or the contentmap CLI.
 *
 * `--bun` matters: the CLI's shebang is `#!/usr/bin/env node`, so `bunx` and
 * `bun run` hand it to Node whenever Node is installed, and the check would
 * pass without Bun having run anything. Deno needs its permissions; `-A` is
 * what its own docs use for a build tool that reads, writes, spawns and
 * fetches.
 */
const argv = {
  bun: {
    file: (file, args) => ['bun', ['--bun', file, ...args]],
    cli: args => ['bun', ['x', '--bun', 'contentmap', ...args]]
  },
  deno: {
    file: (file, args) => ['deno', ['run', '-A', file, ...args]],
    cli: args => ['deno', ['run', '-A', 'npm:contentmap', ...args]]
  }
}[runtime]

const version = spawnSync(runtime, ['--version'], { encoding: 'utf8', shell: windows })
if (version.status !== 0) {
  console.error(`${runtime} is not installed`)
  process.exit(2)
}
const runtimeVersion = version.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? '0.0.0'
console.log(`${runtime} ${version.stdout.trim().split('\n')[0]}\n`)

/**
 * Run a command to completion. Asynchronous on purpose: the HTTP server the
 * remote loader fetches from lives in this process, and spawnSync would block
 * the event loop it answers on, so every build would hang on its own fetch.
 */
const exec = (command, args, cwd, env = {}) =>
  new Promise(done => {
    const child = spawn(command, args, {
      cwd,
      shell: windows,
      env: { ...process.env, NO_COLOR: '1', ...env }
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => (stdout += chunk))
    child.stderr.on('data', chunk => (stderr += chunk))
    const timer = setTimeout(() => child.kill('SIGKILL'), 300_000)
    child.on('error', error => {
      clearTimeout(timer)
      done({ status: null, stdout, stderr, error })
    })
    child.on('close', status => {
      clearTimeout(timer)
      done({ status, stdout, stderr })
    })
  })

/** The version every package in the fixed group shares. */
const PACKAGE_VERSION = JSON.parse(
  await readFile(join(repo, 'packages/contentmap/package.json'), 'utf8')
).version

/** A local stand-in for a CMS, so the remote loader's fetch runs on the runtime. */
const server = createServer((request, response) => {
  response.setHeader('content-type', 'application/json')
  response.end(
    JSON.stringify([
      { tag: 'v1.0.0', name: 'First' },
      { tag: 'v1.1.0', name: 'Second' }
    ])
  )
})
let releasesUrl = ''

async function main() {
  if (part !== 'frameworks') await verifyPackages()
  if (part !== 'project') await verifyFrameworks()
  console.log(`\n${failures === 0 ? 'all passed' : `${failures} failed`} on ${runtime}`)
  process.exitCode = failures === 0 ? 0 : 1
}

async function verifyPackages() {
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)))
  releasesUrl = `http://127.0.0.1:${server.address().port}/releases`
  const work = await mkdtemp(join(tmpdir(), `contentmap-${runtime}-`))
  try {
    // Every publishable package, packed the way `changeset publish` packs it:
    // `workspace:` ranges rewritten, only `files` included.
    const tarballs = join(work, 'tarballs')
    await mkdir(tarballs)
    for (const dir of await readdir(join(repo, 'packages'))) {
      // Not a package: Finder leaves a .DS_Store here.
      if (!existsSync(join(repo, 'packages', dir, 'package.json'))) continue
      const r = await exec(
        'pnpm',
        ['pack', '--pack-destination', tarballs],
        join(repo, 'packages', dir)
      )
      if (r.status !== 0) throw new Error(`pnpm pack failed in packages/${dir}\n${r.stderr}`)
    }
    const tarball = name =>
      `file:${join(tarballs, `${name.replace('@', '').replace('/', '-')}-${PACKAGE_VERSION}.tgz`)}`

    const project = join(work, 'project')
    await writeProject(project, tarball)
    const install = await exec(
      'npm',
      ['install', '--no-audit', '--no-fund', '--loglevel=error'],
      project
    )
    if (install.status !== 0) throw new Error(`npm install failed\n${install.stderr}`)

    await verifyProject(project)
    await verifyInit(join(work, 'init'), project)
    await verifyMigrate(join(work, 'migrate'), project)
  } finally {
    server.close()
    await rm(work, { recursive: true, force: true, maxRetries: 5 })
  }
}

/**
 * The integrations, inside the framework that loads them, on the runtime.
 *
 * Each framework's own CLI runs on the runtime, from the example
 * applications pnpm installed, with the same proof as `verify:examples`: the
 * build has to have run contentmap's afterBuild hook.
 */
async function verifyFrameworks() {
  {
    const r = await exec(...argv.file('scripts/verify-vite.mjs', []), repo)
    check(
      'vite: a real vite build bundles the generated content',
      r.status === 0 && !/FAIL/.test(r.stdout),
      r.stdout + r.stderr
    )
  }
  // [example, package whose CLI builds it, arguments]
  const apps = [
    ['astro', 'astro', ['build']],
    ['nuxt', 'nuxt', ['build']],
    ['webpack', 'webpack-cli', ['--mode', 'production']],
    ['next', 'next', ['build']]
  ]
  for (const [app, cli, args] of apps) {
    // Next on Bun 1.3 fails in Next's own page-data step, with or without
    // contentmap: it cannot load Next 16's compiled server runtime ("Expected
    // CommonJS module to have a function wrapper"). Bun 1.4 loads it, and Next
    // builds. CI installs the latest Bun, so there it always runs.
    if (app === 'next' && runtime === 'bun' && olderThan(runtimeVersion, [1, 4])) {
      console.log(
        `SKIP  next: Next 16 needs Bun 1.4 or later on the Bun runtime (this is ${runtimeVersion})`
      )
      continue
    }
    // webpack on Bun 1.3 exits 0 having written no bundle, with any config.
    if (app === 'webpack' && runtime === 'bun' && olderThan(runtimeVersion, [1, 4])) {
      console.log(
        `SKIP  webpack: it writes nothing on the Bun runtime before 1.4 (this is ${runtimeVersion})`
      )
      continue
    }
    const cwd = join(repo, 'examples', app)
    const bin = await binOf(cwd, cli)
    await exec(process.execPath, ['../check-hook.mjs', 'reset'], cwd)
    const r = await exec(...argv.file(bin, args), cwd)
    const hook = await exec(process.execPath, ['../check-hook.mjs', 'verify'], cwd)
    check(
      `${app}: builds, and the build ran contentmap`,
      r.status === 0 && hook.status === 0,
      `exit ${r.status}\n${r.stdout}${r.stderr}\n${hook.stdout}${hook.stderr}`
    )
  }
}

/** Whether a `major.minor.patch` version is below `[major, minor]`. */
function olderThan(version, [major, minor]) {
  const [a, b] = version.split('.').map(Number)
  return a < major || (a === major && b < minor)
}

/**
 * The file a package's command runs, read from its `bin` field. Frameworks
 * move it between majors: Astro 7 moved `astro.js` to `bin/astro.mjs`.
 */
async function binOf(cwd, name) {
  const dir = join('node_modules', name)
  const { bin } = JSON.parse(await readFile(join(cwd, dir, 'package.json'), 'utf8'))
  const file = typeof bin === 'string' ? bin : (bin[name] ?? Object.values(bin)[0])
  return join(dir, file)
}

async function writeProject(root, tarball) {
  const files = {
    'package.json': JSON.stringify(
      {
        name: 'runtime-check',
        private: true,
        type: 'module',
        dependencies: Object.fromEntries([
          ...[
            'contentmap',
            '@contentmap/markdown',
            '@contentmap/shiki',
            '@contentmap/mdx',
            '@contentmap/image',
            '@contentmap/search',
            '@contentmap/feed',
            '@contentmap/git',
            '@contentmap/migrate'
          ].map(name => [name, tarball(name)]),
          ['zod', '^4.6.6'],
          ['minisearch', '^7.2.0']
        ])
      },
      null,
      2
    ),
    // Bun resolves `contentmap/generated` through tsconfig paths at run
    // time, as a bundler would. Deno does not read tsconfig paths; its
    // import map is the equivalent.
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'preserve',
        moduleResolution: 'bundler',
        paths: { 'contentmap/generated': ['./.contentmap'] }
      }
    }),
    ...(runtime === 'deno'
      ? {
          'deno.json': JSON.stringify({
            imports: { 'contentmap/generated': './.contentmap/index.js' }
          })
        }
      : {}),
    'lib/slug.ts':
      "export const slugify = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-')\n",
    'contentmap.config.ts': CONFIG,
    'content/posts/hello.md':
      '---\ntitle: Hello World\ncover: ./cover.png\n---\n\nSome words.\n\n```ts\nconst answer: number = 42\n```\n',
    'content/posts/second.md': '---\ntitle: Second Post\n---\n\nMore words here.\n',
    'content/notes/note.mdx':
      '---\ntitle: A note\n---\n\nexport const answer = 42\n\n# Hi\n\n<div>{answer}</div>\n',
    'query.mjs': QUERY,
    'alias.ts':
      "import { posts } from 'contentmap/generated'\nconsole.log(JSON.stringify(posts.all().map(p => p.title)))\n",
    'api.mjs': API
  }
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), content)
  }
  // A repository, so the dates come from a commit. As a runner has no identity
  // and a machine may sign every commit, neither is left to its settings.
  const git = (...args) => {
    const { status, stderr } = spawnSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GIT_COMMITTER_DATE: COMMITTED, GIT_AUTHOR_DATE: COMMITTED }
    })
    if (status !== 0) throw new Error(`git ${args[0]} failed\n${stderr}`)
  }
  git('init', '--quiet')
  git('add', 'content')
  git(
    ...['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', '-c', 'commit.gpgsign=false'],
    ...['commit', '--quiet', '-m', 'content']
  )
  // A 4x3 PNG, so the image package has real pixels to measure and hash.
  await writeFile(
    join(root, 'content/posts/cover.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAGklEQVR4nGNgYGD4z8DAwMDEwMDAwMDAAAA0fAMBnOn5VQAAAABJRU5ErkJggg==',
      'base64'
    )
  )
}

const COMMITTED = '2024-03-01T12:00:00Z'

const CONFIG = `import { defineCollection, defineConfig, http } from 'contentmap'
import { markdown } from '@contentmap/markdown'
import { shiki } from '@contentmap/shiki'
import { mdx } from '@contentmap/mdx'
import { image } from '@contentmap/image'
import { miniSearch } from '@contentmap/search'
import { feed, sitemap } from '@contentmap/feed'
import { gitInfo } from '@contentmap/git'
import { z } from 'zod'
// Extensionless, and an enum below: Node's type stripping handles neither, so
// on Node this config loads through the fallback. Each runtime has to load it
// one way or the other.
import { slugify } from './lib/slug'

enum Kind {
  Post = 'post'
}

const posts = defineCollection({
  name: 'posts',
  directory: 'content/posts',
  include: '**/*.md',
  schema: z.object({ title: z.string(), cover: z.string().optional(), content: z.string() }),
  transform: async (doc, ctx) => ({
    ...doc,
    kind: Kind.Post,
    slug: slugify(doc.title),
    html: await ctx.markdown(),
    cover: doc.cover ? await ctx.image(doc.cover) : undefined,
    words: await ctx.cache({ body: doc.content }, () => doc.content.trim().split(/\\s+/).length),
    updated: (await gitInfo(ctx)).updated
  })
})

const notes = defineCollection({
  name: 'notes',
  directory: 'content/notes',
  include: '**/*.mdx',
  schema: z.object({ title: z.string(), content: z.string() }),
  transform: async (doc, ctx) => ({ ...doc, code: await ctx.mdx() }),
  heavy: ['content', 'code']
})

const releases = defineCollection({
  name: 'releases',
  loader: http<{ tag: string; name: string }>({
    url: process.env.RELEASES_URL ?? '',
    id: release => release.tag,
    body: () => '',
    data: release => ({ tag: release.tag, title: release.name })
  }),
  schema: z.object({ tag: z.string(), title: z.string() })
})

export default defineConfig({
  renderer: markdown({ extensions: [await shiki({ theme: 'github-dark' })] }),
  mdx: mdx(),
  images: image(),
  collections: { posts, notes, releases },
  afterBuild: [
    miniSearch({ collections: [posts], fields: ['title', 'content'], store: ['title'], out: 'public/search.json' }),
    feed({
      url: 'https://example.com',
      title: 'Runtime',
      author: { name: 'Ada' },
      items: ctx => ctx.documents(posts).map(post => ({ title: post.title, url: '/' + post.slug, date: post.updated })),
      atom: 'public/atom.xml'
    }),
    sitemap({ url: 'https://example.com', urls: ctx => ctx.documents(posts).map(post => '/' + post.slug) }),
    ctx =>
      ctx.writeFile(
        'public/runtime.json',
        JSON.stringify({ bun: process.versions.bun ?? null, deno: process.versions.deno ?? null })
      )
  ]
})
`

const QUERY = `import { posts, notes, releases } from './.contentmap/index.js'

const hello = await posts.load('hello')
const note = await notes.load('note')
console.log(JSON.stringify({
  posts: posts.all().length,
  slug: hello.slug,
  kind: hello.kind,
  words: hello.words,
  highlighted: hello.html.includes('<span style='),
  cover: hello.cover && { width: hello.cover.width, height: hello.cover.height, src: hello.cover.src },
  mdx: typeof note.code === 'string' && note.code.includes('answer'),
  releases: releases.all().map(r => r.tag),
  titles: posts.select('title').all().map(p => p.title)
}))
`

const API = `import { createBuilder } from 'contentmap'

const builder = createBuilder({ root: process.cwd() })
const result = await builder.build()
await builder.close()
console.log(JSON.stringify({ errors: result.errors, documents: result.documents }))
`

/** Digest of every file under a directory, to prove a command wrote nothing. */
async function snapshot(dir) {
  const hash = createHash('sha256')
  const walk = async at => {
    for (const entry of (await readdir(at, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : 1
    )) {
      const path = join(at, entry.name)
      if (entry.isDirectory()) await walk(path)
      else hash.update(path).update(await readFile(path))
    }
  }
  await walk(dir)
  return hash.digest('hex')
}

/** The JSON a command printed: all of stdout, or its last line after any logging. */
const json = text => {
  for (const candidate of [text, text.trim().split('\n').at(-1)]) {
    try {
      return JSON.parse(candidate)
    } catch {
      // try the next shape
    }
  }
  return undefined
}

async function verifyProject(root) {
  const env = { RELEASES_URL: releasesUrl }
  const run = (command, ...params) => exec(...command(...params), root, env)
  const say = r =>
    `exit ${r.status}${r.error ? ` (${r.error.message})` : ''}\n${r.stdout}${r.stderr}`

  // build, through the command a user types
  {
    const r = await exec(...argv.cli(['build']), root, env)
    check(`build: exits 0`, r.status === 0, say(r))
    check(
      `build: reports 5 documents`,
      /built 5 documents in 3 collections/.test(r.stderr + r.stdout),
      say(r)
    )
    const ran = JSON.parse(
      await readFile(join(root, 'public/runtime.json'), 'utf8').catch(() => '{}')
    )
    check(
      `build: ran on ${runtime}, not on Node`,
      typeof ran[runtime] === 'string',
      JSON.stringify(ran)
    )
    const search = JSON.parse(
      await readFile(join(root, 'public/search.json'), 'utf8').catch(() => 'null')
    )
    const atom = await readFile(join(root, 'public/atom.xml'), 'utf8').catch(() => '')
    check(
      'build: the feed has the date of the commit',
      atom.includes('2024-03-01T12:00:00') && atom.includes('https://example.com/hello-world'),
      atom
    )
    const map = await readFile(join(root, 'public/sitemap.xml'), 'utf8').catch(() => '')
    check('build: the sitemap lists the pages', map.includes('/hello-world</loc>'), map)
    check(
      'build: afterBuild wrote the search index',
      search !== null && typeof search.index === 'object'
    )
  }

  // the generated modules, imported by the runtime with no bundler
  {
    const r = await run(argv.file, 'query.mjs', [])
    const out = json(r.stdout) ?? {}
    check('generated: imports and queries', r.status === 0 && out.posts === 2, say(r))
    check(
      'generated: the transform ran, enum and extensionless import included',
      out.kind === 'post' && out.slug === 'hello-world',
      JSON.stringify(out)
    )
    check('generated: ctx.cache() result kept', out.words === 9, JSON.stringify(out))
    check(
      'generated: Shiki highlighted the code block',
      out.highlighted === true,
      JSON.stringify(out)
    )
    check(
      'generated: image measured and copied',
      out.cover?.width === 4 &&
        out.cover?.height === 3 &&
        existsSync(join(root, 'public', out.cover?.src ?? 'missing')),
      JSON.stringify(out.cover)
    )
    check('generated: MDX compiled', out.mdx === true, JSON.stringify(out))
    check(
      'generated: remote collection fetched over HTTP',
      JSON.stringify(out.releases) === '["v1.0.0","v1.1.0"]',
      JSON.stringify(out)
    )
    check(
      'generated: select() projects',
      JSON.stringify(out.titles) === '["Hello World","Second Post"]',
      JSON.stringify(out)
    )
  }

  // contentmap/generated, resolved the way this runtime resolves aliases
  {
    const r = await run(argv.file, 'alias.ts', [])
    check(
      `generated: contentmap/generated resolves (${runtime === 'bun' ? 'tsconfig paths' : 'deno.json imports'})`,
      r.status === 0 && json(r.stdout)?.length === 2,
      say(r)
    )
  }

  // the builder API
  {
    const r = await run(argv.file, 'api.mjs', [])
    const out = json(r.stdout) ?? {}
    check(
      'createBuilder(): builds with no errors',
      r.status === 0 && out.errors === 0 && out.documents === 5,
      say(r)
    )
  }

  // check: a failure is exit 1 with the field named, and nothing is written
  {
    await writeFile(join(root, 'content/posts/broken.md'), '---\ndate: 2026-01-01\n---\nno title\n')
    const before = await snapshot(join(root, '.contentmap'))
    const r = await run(argv.cli, ['check'])
    check('check: exits 1 on an invalid document', r.status === 1, say(r))
    check(
      'check: names the document and the field',
      /broken\.md/.test(r.stdout + r.stderr) && /title/.test(r.stdout + r.stderr),
      say(r)
    )
    const j = await run(argv.cli, ['check', '--json'])
    const envelope = json(j.stdout)
    check(
      'check --json: a parseable envelope with the error',
      j.status === 1 && envelope?.errors >= 1,
      say(j)
    )
    check('check: wrote nothing', (await snapshot(join(root, '.contentmap'))) === before)
    await rm(join(root, 'content/posts/broken.md'))
  }

  // dev: a content edit and a config dependency edit both rebuild, and an
  // interrupt ends it cleanly
  await verifyDev(root, env)

  // clean
  {
    const r = await run(argv.cli, ['clean'])
    check('clean: exits 0', r.status === 0, say(r))
    check(
      'clean: removes the generated modules',
      !existsSync(join(root, '.contentmap/index.js')),
      say(r)
    )
  }
}

async function verifyDev(root, env) {
  const [command, args] = argv.cli(['dev'])
  const child = spawn(command, args, {
    cwd: root,
    shell: windows,
    env: { ...process.env, NO_COLOR: '1', ...env }
  })
  let output = ''
  child.stdout.on('data', chunk => (output += chunk))
  child.stderr.on('data', chunk => (output += chunk))
  const exited = new Promise(done => child.on('exit', (code, signal) => done({ code, signal })))

  const until = async (label, test, ms = 30_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await test()) return true
      await new Promise(done => setTimeout(done, 100))
    }
    check(label, false, output)
    return false
  }
  const module = name => readFile(join(root, '.contentmap/posts', name), 'utf8').catch(() => '')

  try {
    if (!(await until('dev: starts watching', () => /watching/.test(output)))) return
    check('dev: starts watching', true)

    await writeFile(
      join(root, 'content/posts/second.md'),
      '---\ntitle: Second Post, Edited\n---\n\nMore words here.\n'
    )
    if (
      await until('dev: a content edit rebuilds', async () =>
        (await module('second.js')).includes('Second Post, Edited')
      )
    )
      check('dev: a content edit rebuilds', true)

    // A file the config imports, not the config itself: the reload has to
    // find it through the dependency scan.
    await writeFile(
      join(root, 'lib/slug.ts'),
      "export const slugify = (s: string): string => 'x-' + s.toLowerCase().replace(/[^a-z0-9]+/g, '-')\n"
    )
    if (
      await until('dev: editing a file the config imports reloads it', async () =>
        (await module('hello.js')).includes('x-hello-world')
      )
    )
      check('dev: editing a file the config imports reloads it', true)

    // And the config itself, which Bun kept serving as it first was.
    const path = join(root, 'contentmap.config.ts')
    const config = await readFile(path, 'utf8')
    await writeFile(path, config.replace('slugify(', "'config-' + slugify("))
    if (
      await until('dev: editing the config itself reloads it', async () =>
        (await module('hello.js')).includes('config-x-hello-world')
      )
    )
      check('dev: editing the config itself reloads it', true)
  } finally {
    child.kill('SIGINT')
    const timeout = new Promise(done => setTimeout(() => done('timeout'), 10_000))
    const result = await Promise.race([exited, timeout])
    if (result === 'timeout') child.kill('SIGKILL')
    if (!windows) {
      check(
        'dev: exits 0 on an interrupt',
        result !== 'timeout' && result.code === 0,
        `${JSON.stringify(result)}\n${output}`
      )
    }
  }
}

async function verifyInit(dir, project) {
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'fresh', private: true, type: 'module' })
  )
  // The installed CLI, run from a project that has none of its own.
  const cli = join(project, 'node_modules/contentmap/dist/cli.js')
  const r = await exec(...argv.file(cli, ['init']), dir)
  const out = r.stdout + r.stderr
  check(
    'init: exits 0 and writes a config',
    r.status === 0 && existsSync(join(dir, 'contentmap.config.ts')),
    out
  )
  const expected =
    runtime === 'bun'
      ? ['bun add contentmap zod', 'bunx --bun contentmap build']
      : ['deno add npm:contentmap npm:zod', 'deno run -A npm:contentmap build']
  check(
    `init: tells a ${runtime} user ${runtime}'s commands`,
    expected.every(text => out.includes(text)),
    out
  )
}

async function verifyMigrate(dir, project) {
  await cp(join(repo, 'packages/migrate/test/fixtures/markdown'), dir, { recursive: true })
  const cli = join(project, 'node_modules/@contentmap/migrate/dist/cli.js')
  const r = await exec(...argv.file(cli, ['--root', dir]), dir)
  check(
    'migrate: converts a Contentlayer config',
    r.status === 0 && existsSync(join(dir, 'contentmap.config.ts')),
    r.stdout + r.stderr
  )
}

await main()
