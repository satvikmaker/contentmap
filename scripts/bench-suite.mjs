// The published head-to-head benchmark.
//
// Every number on the website's benchmarks page comes from one run of this
// script inside the pinned container that `scripts/bench-docker.sh` starts, so
// a run on a laptop and a run on a server execute the same software. Each run
// writes a new dated file to website/content/benchmarks/, and the site keeps
// every one of them as the benchmark history.
//
// It installs each tool from the npm registry at an exact version, gives them
// all the same corpus and the same job (frontmatter, schema validation, typed
// output with the body kept), and measures:
//
//   install     bytes and packages `npm install` puts on disk
//   build       cold and warm builds, ROUNDS times, tools in a rotating order
//   violation   what each tool does with one document that fails its schema
//   bundle      what a page that lists 10 of 5,000 documents ships, minified
//   footprint   contentmap alone, and its client runtime
//
// Timings are the wall clock of each tool's own CLI process. The first round
// is a warm-up and is thrown away. CPU steal time is read from /proc/stat
// around the timed rounds: on a virtual machine, steal is a noisy neighbour
// taking cycles, and a run with much of it is marked unreliable rather than
// published as a ranking.
//
// Usage: node scripts/bench-suite.mjs [--out file.json] [--rounds 7] [--corpus 1000]
//        [--bundle-docs 5000] [--only contentmap,velite] [--keep]
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { availableParallelism, cpus, loadavg, release, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { gzipSync } from 'node:zlib'

const exec = promisify(execFile)
const REPO = resolve(import.meta.dirname, '..')
const { values: opts } = parseArgs({
  options: {
    out: { type: 'string' },
    rounds: { type: 'string', default: '7' },
    corpus: { type: 'string', default: '1000' },
    'bundle-docs': { type: 'string', default: '5000' },
    only: { type: 'string' },
    keep: { type: 'boolean', default: false }
  }
})
const ROUNDS = Number(opts.rounds)
const WARMUP = 1
const N = Number(opts.corpus)
const BUNDLE_N = Number(opts['bundle-docs'])
const WORK = join(REPO, '.bench-suite')
// More than this share of CPU time stolen by the hypervisor and the timings
// are published as orientation only.
const STEAL_LIMIT = 0.02

const ZOD4 = 'zod@4.6.7'
const ZOD3 = 'zod@3.25.76'

/** Every tool, at an exact version, doing the same job. */
const TOOLS = [
  {
    id: 'contentmap',
    label: 'contentmap',
    validator: ZOD4.replace('@', ' '),
    install: ['__TARBALL__', ZOD4],
    version: '__VERSION__',
    bin: 'contentmap',
    args: ['build'],
    clean: ['.contentmap'],
    output: '.contentmap',
    outputExclude: ['.cache'],
    files: {
      'contentmap.config.ts': `import { defineConfig, defineCollection } from 'contentmap'
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md',
  schema: z.object({ title: z.string(), date: z.coerce.date(), tags: z.array(z.string()), content: z.string() })
})
export default defineConfig({ collections: { posts } })
`
    },
    documents: async dir =>
      (await readdir(join(dir, '.contentmap/posts'))).filter(f => f.endsWith('.js') && f !== 'index.js')
        .length,
    // What `import { posts } from 'contentmap/generated'` resolves to.
    page: `import { posts } from './.contentmap/index.js'
const cards = posts.select('title').sortBy('title').limit(10).all()
console.log(cards.map(c => c.title).join())
`
  },
  {
    id: 'content-collections',
    label: 'Content Collections',
    validator: ZOD3.replace('@', ' '),
    install: ['@content-collections/core@0.15.5', '@content-collections/cli@0.1.10', ZOD3],
    version: '0.15.5',
    bin: 'content-collections',
    args: ['build'],
    clean: ['.content-collections'],
    output: '.content-collections/generated',
    files: {
      'content-collections.ts': `import { defineCollection, defineConfig } from '@content-collections/core'
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '**/*.md', parser: 'frontmatter',
  schema: z.object({ title: z.string(), date: z.string(), tags: z.array(z.string()), content: z.string() })
})
export default defineConfig({ content: [posts] })
`
    },
    documents: async dir => {
      const mod = await import(`${join(dir, '.content-collections/generated/allPosts.js')}?${Date.now()}`)
      return mod.default.length
    },
    page: `import { allPosts } from './.content-collections/generated/index.js'
const cards = allPosts.map(p => ({ title: p.title })).sort((a, b) => a.title.localeCompare(b.title)).slice(0, 10)
console.log(cards.map(c => c.title).join())
`
  },
  {
    id: 'velite',
    label: 'Velite',
    validator: 'built in',
    install: ['velite@0.4.0'],
    version: '0.4.0',
    bin: 'velite',
    args: ['build'],
    clean: ['.velite', 'public'],
    output: '.velite',
    files: {
      'velite.config.ts': `import { defineConfig, defineCollection, s } from 'velite'
const posts = defineCollection({
  name: 'Post', pattern: '**/*.md',
  schema: s.object({ title: s.string(), date: s.isodate(), tags: s.array(s.string()), content: s.raw() })
})
export default defineConfig({ root: 'content', collections: { posts } })
`
    },
    documents: async dir => JSON.parse(await readFile(join(dir, '.velite/posts.json'), 'utf8')).length,
    page: `import { posts } from './.velite/index.js'
const cards = posts.map(p => ({ title: p.title })).sort((a, b) => a.title.localeCompare(b.title)).slice(0, 10)
console.log(cards.map(c => c.title).join())
`
  },
  {
    id: 'contentlayer2',
    label: 'Contentlayer2',
    validator: 'built in',
    install: ['contentlayer2@0.5.8'],
    version: '0.5.8',
    bin: 'contentlayer2',
    args: ['build'],
    clean: ['.contentlayer'],
    output: '.contentlayer/generated',
    files: {
      'contentlayer.config.ts': contentlayerConfig('contentlayer2/source-files')
    },
    documents: async dir =>
      JSON.parse(await readFile(join(dir, '.contentlayer/generated/Post/_index.json'), 'utf8')).length,
    page: `import { allPosts } from './.contentlayer/generated/index.mjs'
const cards = allPosts.map(p => ({ title: p.title })).sort((a, b) => a.title.localeCompare(b.title)).slice(0, 10)
console.log(cards.map(c => c.title).join())
`
  },
  {
    id: 'contentlayer',
    label: 'Contentlayer',
    validator: 'built in',
    install: ['contentlayer@0.3.4'],
    version: '0.3.4',
    bin: 'contentlayer',
    args: ['build'],
    clean: ['.contentlayer'],
    output: '.contentlayer/generated',
    files: {
      'contentlayer.config.ts': contentlayerConfig('contentlayer/source-files')
    },
    documents: async dir =>
      JSON.parse(await readFile(join(dir, '.contentlayer/generated/Post/_index.json'), 'utf8')).length,
    page: `import { allPosts } from './.contentlayer/generated/index.mjs'
const cards = allPosts.map(p => ({ title: p.title })).sort((a, b) => a.title.localeCompare(b.title)).slice(0, 10)
console.log(cards.map(c => c.title).join())
`
  }
].filter(t => !opts.only || opts.only.split(',').includes(t.id))

function contentlayerConfig(from) {
  // Contentlayer renders every Markdown body to HTML whatever the config says;
  // that work is part of its numbers, and the page says so.
  return `import { defineDocumentType, makeSource } from '${from}'
export const Post = defineDocumentType(() => ({
  name: 'Post', filePathPattern: '**/*.md',
  fields: { title: { type: 'string', required: true }, date: { type: 'date', required: true }, tags: { type: 'list', of: { type: 'string' }, required: true } }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`
}

// --- the corpus ------------------------------------------------------------

// Prose that does not repeat. A body made of one sentence over and over
// compresses about 60 times under gzip, which flatters whichever tool ships the
// most of it; real writing compresses about three times. The words come from a
// seeded generator, so every run on every machine writes the same corpus.
const WORDS = (
  'the a content page build file field schema type query index document module value table index team ' +
  'release write read keep change test check render image link title date draft post guide note list ' +
  'small large quick slow early late new old first last every other same simple clear exact honest ' +
  'project server browser editor reader author system version number result report error warning ' +
  'markdown frontmatter collection reference output cache source loader plugin runtime bundle ' +
  'before after during while because although unless until since where when which that this those ' +
  'make take give find show move turn start stop open close carry hold bring send learn explain ' +
  'river garden morning window letter kitchen station harbour mountain library market evening ' +
  'quietly rarely often almost nearly always never sometimes slowly carefully finally clearly'
).split(' ')

function mulberry32(seed) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** About `chars` characters of paragraphs, the same for the same seed. */
function prose(seed, chars) {
  const random = mulberry32(seed)
  const paragraphs = []
  let length = 0
  while (length < chars) {
    const sentences = []
    for (let s = 0; s < 3 + Math.floor(random() * 3); s++) {
      const words = Array.from({ length: 6 + Math.floor(random() * 12) }, () => WORDS[Math.floor(random() * WORDS.length)])
      const sentence = words.join(' ')
      sentences.push(`${sentence[0].toUpperCase()}${sentence.slice(1)}.`)
    }
    const paragraph = sentences.join(' ')
    paragraphs.push(paragraph)
    length += paragraph.length + 2
  }
  return `${paragraphs.join('\n\n')}\n`
}

// The same sizes the first runs used: about 460 characters of body for the
// build corpus, and 1,470 for the bundle corpus.
const BUILD_BODY = 460
const BUNDLE_BODY = 1470
const doc = (i, body) =>
  `---\ntitle: Post ${i}\ndate: 2026-01-${String((i % 28) + 1).padStart(2, '0')}\ntags: [a, b]\n---\n\n# Post ${i}\n\n${typeof body === 'number' ? prose(i + 1, body) : body}`

async function writeCorpus(dir, n, body) {
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  // In batches: thousands of writes at once is how a benchmark trips the file
  // descriptor limit it is meant to be measuring around.
  for (let i = 0; i < n; i += 200) {
    await Promise.all(
      Array.from({ length: Math.min(200, n - i) }, (_, k) =>
        writeFile(join(dir, `p${i + k}.md`), doc(i + k, body))
      )
    )
  }
}

// --- measuring ---------------------------------------------------------------

async function walkSize(path, exclude = []) {
  let total = 0
  const walk = async p => {
    let entries
    try {
      entries = await readdir(p, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (p === path && exclude.includes(e.name)) continue
      const child = join(p, e.name)
      if (e.isDirectory()) await walk(child)
      else if (e.isFile()) total += (await stat(child)).size
    }
  }
  await walk(path)
  return total
}

/**
 * Installed packages: every directory directly inside a node_modules (scoped
 * ones counted inside their scope), following only nested node_modules.
 * Walking inside a package would count its subpath package.json files, and zod
 * ships several.
 */
async function packageCount(nodeModules) {
  let n = 0
  const walk = async dir => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      const child = join(dir, e.name)
      if (e.name.startsWith('@')) {
        for (const scoped of await readdir(child, { withFileTypes: true })) {
          if (!scoped.isDirectory()) continue
          n++
          await walk(join(child, scoped.name, 'node_modules'))
        }
        continue
      }
      n++
      await walk(join(child, 'node_modules'))
    }
  }
  await walk(nodeModules)
  return n
}

/** Run a CLI to completion; resolve with its exit code, duration and output tail. */
function timed(cmd, args, cwd) {
  return new Promise(resolvePromise => {
    const started = performance.now()
    // Contentlayer finds its config from $PWD, not the process's working
    // directory, so a stale PWD sends it looking in the wrong folder.
    const env = { ...process.env, PWD: cwd, INIT_CWD: cwd, NO_COLOR: '1', FORCE_COLOR: '0' }
    const child = spawn(cmd, args, { cwd, env })
    let out = ''
    const keep = chunk => {
      out = (out + chunk).slice(-4000)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.on('close', code => resolvePromise({ code, ms: performance.now() - started, out }))
    child.on('error', error => resolvePromise({ code: -1, ms: performance.now() - started, out: String(error) }))
  })
}

/** CPU time counters from /proc/stat; undefined where there is none. */
async function cpuTimes() {
  try {
    const line = (await readFile('/proc/stat', 'utf8')).split('\n')[0]
    const f = line.trim().split(/\s+/).slice(1).map(Number)
    return { total: f.reduce((a, b) => a + b, 0), steal: f[7] ?? 0 }
  } catch {
    return undefined
  }
}

const median = xs => {
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const stats = xs => ({
  median: Math.round(median(xs)),
  min: Math.round(Math.min(...xs)),
  max: Math.round(Math.max(...xs)),
  runs: xs.map(x => Math.round(x))
})

async function osName() {
  try {
    const text = await readFile('/etc/os-release', 'utf8')
    return /^PRETTY_NAME="?([^"\n]+)"?/m.exec(text)?.[1] ?? `${process.platform} ${release()}`
  } catch {
    return `${process.platform} ${release()}`
  }
}

// --- the run -----------------------------------------------------------------

const startedAt = new Date()
const log = (...a) => console.log(...a)
await rm(WORK, { recursive: true, force: true, maxRetries: 5 })
await mkdir(WORK, { recursive: true })

// contentmap is packed and installed like a published package, so its tree
// is the one a user gets from the registry, not the workspace's symlinks.
const packed = await exec('npm', ['pack', '--silent', '--pack-destination', WORK], {
  cwd: join(REPO, 'packages/contentmap')
})
const tarball = join(WORK, packed.stdout.trim().split('\n').pop())
const cmVersion = JSON.parse(await readFile(join(REPO, 'packages/contentmap/package.json'), 'utf8')).version
for (const tool of TOOLS) {
  tool.install = tool.install.map(x => (x === '__TARBALL__' ? tarball : x))
  if (tool.version === '__VERSION__') tool.version = cmVersion
}

const npmVersion = (await exec('npm', ['--version'])).stdout.trim()
log(`contentmap ${cmVersion} · node ${process.version} · npm ${npmVersion}`)
log(`${cpus()[0]?.model.trim()} · ${availableParallelism()} cores · ${(totalmem() / 1024 ** 3).toFixed(1)} GB`)
log(`corpus ${N} · bundle ${BUNDLE_N} · rounds ${ROUNDS} + ${WARMUP} warm-up\n`)

const results = new Map()

// 1. Install.
for (const tool of TOOLS) {
  const dir = join(WORK, tool.id)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: `bench-${tool.id}`, private: true, type: 'module' }, null, 2)
  )
  for (const [name, content] of Object.entries(tool.files)) await writeFile(join(dir, name), content)
  try {
    await exec('npm', ['install', '--no-audit', '--no-fund', '--save-exact', '--loglevel=error', ...tool.install], {
      cwd: dir,
      timeout: 600_000,
      maxBuffer: 64 * 1024 * 1024
    })
  } catch (error) {
    results.set(tool.id, { error: `install failed: ${String(error.stderr || error.message).trim().split('\n').pop()}` })
    log(`${tool.label.padEnd(20)} install failed`)
    continue
  }
  const installBytes = await walkSize(join(dir, 'node_modules'))
  const packages = await packageCount(join(dir, 'node_modules'))
  results.set(tool.id, { installBytes, packages })
  log(`${tool.label.padEnd(20)} ${(installBytes / 1024 ** 2).toFixed(1).padStart(6)} MB  ${String(packages).padStart(4)} packages`)
}
const live = TOOLS.filter(t => !results.get(t.id).error)

// 2. Builds: one warm-up round, then ROUNDS timed rounds in a rotating order.
for (const tool of live) await writeCorpus(join(WORK, tool.id, 'content'), N, BUILD_BODY)
const timings = new Map(live.map(t => [t.id, { cold: [], warm: [] }]))
const before = await cpuTimes()
let maxLoad = 0
for (let round = 0; round < WARMUP + ROUNDS; round++) {
  const order = live.map((_, i) => live[(i + round) % live.length])
  for (const tool of order) {
    const dir = join(WORK, tool.id)
    for (const p of tool.clean) await rm(join(dir, p), { recursive: true, force: true })
    const bin = join(dir, 'node_modules/.bin', tool.bin)
    const cold = await timed(bin, tool.args, dir)
    const warm = cold.code === 0 ? await timed(bin, tool.args, dir) : cold
    if (cold.code !== 0) {
      results.get(tool.id).error = `build failed: ${cold.out.trim().split('\n').slice(-3).join(' ').slice(0, 300)}`
      live.splice(live.indexOf(tool), 1)
      log(`${tool.label.padEnd(20)} build failed (exit ${cold.code})\n${cold.out.trim().split('\n').slice(-25).join('\n')}`)
      continue
    }
    if (round >= WARMUP) {
      timings.get(tool.id).cold.push(cold.ms)
      timings.get(tool.id).warm.push(warm.ms)
    }
    maxLoad = Math.max(maxLoad, loadavg()[0])
  }
  log(`round ${round + 1}/${WARMUP + ROUNDS}${round < WARMUP ? ' (warm-up)' : ''} · load ${loadavg()[0].toFixed(2)}`)
}
const after = await cpuTimes()
const steal = before && after ? (after.steal - before.steal) / Math.max(1, after.total - before.total) : undefined

for (const tool of live) {
  const r = results.get(tool.id)
  const t = timings.get(tool.id)
  r.cold = stats(t.cold)
  r.warm = stats(t.warm)
  r.outputBytes = await walkSize(join(WORK, tool.id, tool.output), tool.outputExclude)
}

// 3. One valid document and one missing its title: does the build fail?
for (const tool of live) {
  const dir = join(WORK, tool.id)
  await rename(join(dir, 'content'), join(dir, 'content.full'))
  await mkdir(join(dir, 'content'))
  await writeFile(join(dir, 'content/good.md'), doc(1, 'A valid document.\n'))
  await writeFile(
    join(dir, 'content/bad.md'),
    '---\ndate: 2026-01-02\ntags: [a]\n---\n\nThis document has no title.\n'
  )
  for (const p of tool.clean) await rm(join(dir, p), { recursive: true, force: true })
  const runResult = await timed(join(dir, 'node_modules/.bin', tool.bin), tool.args, dir)
  let documents = 0
  try {
    documents = await tool.documents(dir)
  } catch {
    documents = 0
  }
  results.get(tool.id).violation = { exitCode: runResult.code, documents, of: 2 }
  log(`${tool.label.padEnd(20)} invalid document: exit ${runResult.code}, ${documents} of 2 emitted`)
  await rm(join(dir, 'content'), { recursive: true, force: true })
  await rename(join(dir, 'content.full'), join(dir, 'content'))
}

// 4. What a page listing ten titles from BUNDLE_N documents ships.
const { rolldown } = await import('rolldown')
let corpusBytes = 0
for (const tool of live) {
  const dir = join(WORK, tool.id)
  await writeCorpus(join(dir, 'content'), BUNDLE_N, BUNDLE_BODY)
  if (!corpusBytes) corpusBytes = await walkSize(join(dir, 'content'))
  for (const p of tool.clean) await rm(join(dir, p), { recursive: true, force: true })
  const built = await timed(join(dir, 'node_modules/.bin', tool.bin), tool.args, dir)
  if (built.code !== 0) {
    results.get(tool.id).bundleError = `build of ${BUNDLE_N} documents failed`
    continue
  }
  await writeFile(join(dir, 'page.js'), tool.page)
  const bundle = await rolldown({ input: join(dir, 'page.js'), cwd: dir, platform: 'node', onwarn: () => {} })
  const { output } = await bundle.generate({ format: 'esm', minify: true })
  // What the page loads: its entry chunk and every chunk that one imports
  // statically. A chunk reached only through import() loads on demand, and
  // contentmap emits one per document for exactly that reason.
  const chunks = new Map(output.filter(o => o.type === 'chunk').map(c => [c.fileName, c]))
  const loaded = new Set()
  const stack = [output.find(o => o.type === 'chunk' && o.isEntry).fileName]
  while (stack.length) {
    const file = stack.pop()
    if (loaded.has(file)) continue
    loaded.add(file)
    stack.push(...chunks.get(file).imports)
  }
  const code = [...loaded].map(file => chunks.get(file).code).join('\n')
  results.get(tool.id).bundleBytes = Buffer.byteLength(code)
  results.get(tool.id).bundleGzipBytes = gzipSync(code).length
  log(`${tool.label.padEnd(20)} page ships ${(Buffer.byteLength(code) / 1024).toFixed(1)} KB`)
}

// 5. contentmap on its own, and the runtime a browser downloads.
let footprint
let runtimeGzipBytes
if (results.get('contentmap')?.installBytes) {
  const core = join(WORK, 'core')
  await mkdir(core, { recursive: true })
  await writeFile(join(core, 'package.json'), '{"name":"bench-core","private":true}')
  await exec('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', tarball], { cwd: core })
  const cm = results.get('contentmap')
  footprint = {
    core: { packages: await packageCount(join(core, 'node_modules')), bytes: await walkSize(join(core, 'node_modules')) },
    withZod: { packages: cm.packages, bytes: cm.installBytes }
  }
  const runtime = await rolldown({
    input: join(WORK, 'contentmap/node_modules/contentmap/dist/runtime/index.js'),
    onwarn: () => {}
  })
  const { output } = await runtime.generate({ format: 'esm', minify: true })
  runtimeGzipBytes = gzipSync(output[0].code).length
}

// --- the record --------------------------------------------------------------

const env = process.env
const mb = bytes => Math.round((bytes / 1024 ** 2) * 10) / 10
const kb = bytes => Math.round((bytes / 1024) * 10) / 10
const date = startedAt.toISOString().slice(0, 10)
// Steal time only sees the hypervisor. Inside Docker Desktop it reads the
// Linux VM, which knows nothing of what else the laptop is doing, so a run is
// only a ranking when its operator says the machine was dedicated to it.
const dedicated = env.BENCH_DEDICATED === '1'
const reliable = steal !== undefined && steal < STEAL_LIMIT && Boolean(env.BENCH_IMAGE) && dedicated
const ours = results.get('contentmap')
const theirsCC = results.get('content-collections')

const record = {
  schema: 2,
  date,
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  title: `Head-to-head, ${N.toLocaleString('en-GB')} Markdown documents`,
  command: 'pnpm bench:docker',
  script: 'scripts/bench-suite.mjs',
  commit: env.BENCH_COMMIT ?? undefined,
  corpus: N,
  machine: {
    cpu: env.BENCH_HOST_CPU || cpus()[0]?.model.trim() || 'unknown',
    cores: availableParallelism(),
    memoryGb: Math.round((totalmem() / 1024 ** 3) * 10) / 10,
    os: await osName(),
    node: process.version.slice(1)
  },
  environment: {
    ...(env.BENCH_HOST_LABEL ? { host: env.BENCH_HOST_LABEL } : {}),
    ...(env.BENCH_HOST_OS ? { hostOs: env.BENCH_HOST_OS } : {}),
    ...(env.BENCH_HOST_KERNEL ? { kernel: env.BENCH_HOST_KERNEL } : { kernel: release() }),
    ...(env.BENCH_HOST_CPUS ? { hostCpus: Number(env.BENCH_HOST_CPUS) } : {}),
    ...(env.BENCH_HOST_MEMORY_GB ? { hostMemoryGb: Number(env.BENCH_HOST_MEMORY_GB) } : {}),
    ...(env.BENCH_DOCKER ? { docker: env.BENCH_DOCKER } : {}),
    ...(env.BENCH_IMAGE ? { image: env.BENCH_IMAGE } : {}),
    ...(env.BENCH_IMAGE_DIGEST ? { imageDigest: env.BENCH_IMAGE_DIGEST } : {}),
    ...(env.BENCH_CPUSET ? { cpuset: env.BENCH_CPUSET } : {}),
    ...(env.BENCH_MEMORY ? { memoryLimit: env.BENCH_MEMORY } : {}),
    npm: npmVersion,
    ...(steal === undefined ? {} : { stealPercent: Math.round(steal * 1000) / 10 })
  },
  method: {
    rounds: ROUNDS,
    warmup: WARMUP,
    order: 'rotating',
    timer: "wall clock of each tool's CLI process",
    body: 'kept by every tool',
    corpus: 'seeded, non-repeating prose'
  },
  loadAverage: Math.round(maxLoad * 100) / 100,
  timingsReliable: reliable,
  note: reliable
    ? `Run in ${env.BENCH_IMAGE} on a dedicated ${env.BENCH_HOST_LABEL ?? 'machine'}, with ${(steal * 100).toFixed(1)}% of CPU time stolen by the hypervisor. Timings are medians of ${ROUNDS} rounds after a warm-up.`
    : `Timings are shown for orientation only: ${
        steal === undefined
          ? 'this machine reports no steal time, so noise from other work cannot be ruled out'
          : !dedicated
            ? 'the machine was not declared dedicated to the run (BENCH_DEDICATED=1)'
            : `${(steal * 100).toFixed(1)}% of CPU time was stolen by the hypervisor`
      }.`,
  tools: TOOLS.map(tool => {
    const r = results.get(tool.id) ?? {}
    return {
      id: tool.id,
      label: tool.label,
      version: tool.version,
      validator: tool.validator,
      ...(r.error ? { error: r.error } : {}),
      ...(r.packages === undefined ? {} : { packages: r.packages, installBytes: r.installBytes }),
      ...(r.outputBytes === undefined ? {} : { outputBytes: r.outputBytes }),
      ...(r.cold ? { coldMs: r.cold.median, warmMs: r.warm.median, cold: r.cold, warm: r.warm } : {}),
      ...(r.violation ? { violation: r.violation } : {}),
      ...(r.bundleBytes === undefined
        ? {}
        : { bundleKb: kb(r.bundleBytes), bundleGzipKb: kb(r.bundleGzipBytes) })
    }
  }),
  bundle: {
    command: 'pnpm bench:docker',
    script: 'scripts/bench-suite.mjs',
    documents: BUNDLE_N,
    question: `What does a page that renders 10 cards from a ${BUNDLE_N.toLocaleString('en-GB')}-document collection ship?`,
    corpusKb: kb(corpusBytes),
    contentmapKb: ours?.bundleBytes === undefined ? 0 : kb(ours.bundleBytes),
    contentmapGzipKb: ours?.bundleGzipBytes === undefined ? 0 : kb(ours.bundleGzipBytes),
    contentCollectionsKb: theirsCC?.bundleBytes === undefined ? 0 : kb(theirsCC.bundleBytes),
    contentCollectionsDate: date,
    runtimeGzipBytes: runtimeGzipBytes ?? 0,
    runtimeBudgetBytes: 1024
  },
  ...(footprint
    ? {
        footprint: {
          command: 'pnpm bench:docker',
          script: 'scripts/bench-suite.mjs',
          core: { packages: footprint.core.packages, mb: mb(footprint.core.bytes) },
          withZod: { packages: footprint.withZod.packages, mb: mb(footprint.withZod.bytes) }
        }
      }
    : {})
}

const json = `${JSON.stringify(record, null, 2)}\n`
if (opts.out) {
  await writeFile(resolve(opts.out), json)
  log(`\nwrote ${opts.out}`)
} else {
  process.stdout.write(`\n${json}`)
}
if (!opts.keep) await rm(WORK, { recursive: true, force: true, maxRetries: 5 })
if (!existsSync(WORK)) log('cleaned up .bench-suite/')
