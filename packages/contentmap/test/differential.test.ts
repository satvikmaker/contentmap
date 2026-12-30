import { EventEmitter } from 'node:events'
import { existsSync, realpathSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import type { FSWatcher } from 'chokidar'
import { describe, expect } from 'vitest'
import { createBuilder, type Builder } from '../src/builder.ts'
import type { BuildResult } from '../src/types.ts'
import { fixtureTest } from './helpers.ts'

/**
 * After any sequence of edits, a running dev session must have written exactly
 * what a first build of the same files writes.
 *
 * Nothing here says what the output should be. Random edits are made to one
 * small project that uses every way a document can depend on something else,
 * and after each the session's output is compared with a clean build in a new
 * directory. The seeds are fixed, so a failure is the same on every run, and it
 * is reduced to the few steps that cause it before it is printed.
 */

interface Options {
  sort: boolean
  heavy: string
  version: number
  policy: string
  format: string
  assetsName: string
  collections: string
  /** A syntax error, which must leave the last good output alone. */
  broken: boolean
}

const OPTIONS: Options = {
  sort: false,
  heavy: '',
  version: 1,
  policy: 'skip',
  format: 'modules',
  assetsName: '[name]-[hash:8].[ext]',
  collections: 'posts, authors, tags, settings, remote',
  broken: false
}

/** Plain JavaScript with its own schemas: a reload has nothing to resolve. */
const configOf = (o: Options): string => `
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { VERSION } from './lib/helper.mjs'

const fields = (required, ...optional) => ({ '~standard': { version: 1, vendor: 'test', validate: input => {
  if (typeof input[required] !== 'string') return { issues: [{ message: required + ' must be a string', path: [required] }] }
  return { value: Object.fromEntries(Object.entries(input).filter(([k]) => k === required || optional.includes(k))) }
} } })

const tags = {
  directory: 'content/tags', include: '*.yaml', schema: fields('label', 'hide'),
  draft: tag => tag.hide === true,
  transform: tag => ({ ...tag, helper: VERSION })
}
const authors = {
  directory: 'content/authors', include: '*.{yaml,json}', schema: fields('name', 'tag', 'mentor'),
  transform: async (author, ctx) => ({
    ...author,
    tag: author.tag && (await ctx.resolve('tags', author.tag)).label,
    mentor: author.mentor && await ctx.reference('authors', author.mentor)
  })
}
const settings = { directory: 'content/settings', include: '*.yaml', single: true, schema: fields('site') }
const remote = {
  loader: { name: 'file', load: async ctx => {
    const text = await readFile(new URL('./remote.json', import.meta.url), 'utf8')
    if (text === 'down') throw new Error('the remote is down')
    return { fromCache: false, records: JSON.parse(text).map(data => ({ id: data.id, data, digest: ctx.digest(JSON.stringify(data)) })) }
  } },
  schema: fields('id', 'author'),
  transform: async (record, ctx) => ({
    id: record.id,
    author: record.author && (await ctx.resolve('authors', record.author)).name,
    others: (await ctx.siblings()).length
  })
}
const posts = {
  directory: 'content/posts', include: '**/*.md',
  schema: fields('title', 'content', 'author', 'maybe', 'tags', 'all', 'near', 'parent', 'remote', 'image', 'maybeImage', 'watch', 'cache', 'order', 'draft', 'skip'),
  draft: post => post.draft === true,
  ${o.heavy ? `heavy: ['${o.heavy}'],` : ''}
  ${o.sort ? 'sort: (a, b) => (b.order ?? 0) - (a.order ?? 0),' : ''}
  transform: async (post, ctx) => {
    if (post.skip) ctx.skip('asked to')
    const out = { title: post.title, content: post.content, order: post.order, version: ${o.version} }
    if (post.author) out.author = await ctx.resolve('authors', post.author)
    if (post.maybe) out.maybe = await ctx.resolve('authors', post.maybe).then(a => a.name, () => 'nobody')
    if (post.tags) out.tags = (await ctx.resolveMany('tags', post.tags)).map(t => t.label)
    if (post.all) out.all = (await ctx.documents('tags')).map(t => t._meta.id + '=' + t.label)
    if (post.near) out.near = (await ctx.siblings()).map(p => p._meta.id + '=' + p.title)
    if (post.parent) out.parent = (await ctx.resolve('posts', post.parent)).title
    if (post.remote) out.remote = (await ctx.documents('remote')).map(r => r.id + '=' + r.author)
    if (post.image) out.image = await ctx.asset(post.image)
    if (post.maybeImage) out.maybeImage = await ctx.asset(post.maybeImage).catch(() => 'no image')
    if (post.cache) out.cached = await ctx.cache({ title: post.title }, () => post.title.toUpperCase())
    if (post.watch) {
      ctx.addWatchFile(post.watch)
      out.watched = await readFile(resolve(dirname(ctx.sourcePath), post.watch), 'utf8').catch(() => 'absent')
      if (out.watched === 'bad') throw new Error('the watched file is bad')
    }
    return out
  }
}
export default {
  onValidationError: '${o.policy}',
  output: { format: '${o.format}', assetsName: '${o.assetsName}' },
  collections: { ${o.collections} }
}
${o.broken ? 'const = 1' : ''}
`

type Step =
  | { do: 'write'; path: string; text: string }
  | { do: 'remove'; path: string }
  | { do: 'move'; from: string; to: string }
  | { do: 'config'; change: Partial<Options> }
  /** `contentmap build` in another terminal, then an edit for dev to act on. */
  | { do: 'build beside'; drafts: boolean }
  /** Stopping dev and starting it again, on the cache it left. */
  | { do: 'restart' }

const START: Step[] = [
  { do: 'write', path: 'content/authors/team.json', text: '[{"name":"N0"},{"name":"N1"}]' },
  { do: 'write', path: 'content/tags/x.yaml', text: 'label: X\n' },
  { do: 'write', path: 'content/settings/site.yaml', text: 'site: S\n' },
  { do: 'write', path: 'content/posts/a.md', text: '---\ntitle: A\n---\nbody\n' },
  { do: 'write', path: 'content/posts/img/p.png', text: 'image 1' },
  { do: 'write', path: 'shared/s.png', text: 'image 0' },
  { do: 'write', path: 'shared/watched.txt', text: 'text 0' },
  { do: 'write', path: 'lib/helper.mjs', text: 'export const VERSION = 1\n' },
  { do: 'write', path: 'remote.json', text: '[{"id":"r1"}]' }
]

/** mulberry32: small, and the same everywhere for one seed. */
function randomFrom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomStep(random: () => number): Step {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!
  const maybe = (chance: number): boolean => random() < chance
  const upTo = (n: number): number => Math.floor(random() * n)
  const posts = ['a', 'b', 'c', 'dir/d', 'dir/e']
  const authors = ['team[0]', 'team[1]', 'ann', 'bob']
  const writeOrRemove = (path: string, text: string): Step =>
    maybe(0.3) ? { do: 'remove', path } : { do: 'write', path, text }

  const post = (): Step => {
    const id = pick(posts)
    const up = id.includes('/') ? '../' : './'
    const front: Record<string, unknown> = { title: maybe(0.08) ? 5 : `T${upTo(5)}` }
    if (maybe(0.3)) front['author'] = pick(authors)
    if (maybe(0.2)) front['maybe'] = pick(authors)
    if (maybe(0.25)) front['tags'] = [pick(['x', 'y', 'z'])]
    if (maybe(0.2)) front['all'] = true
    if (maybe(0.2)) front['near'] = true
    if (maybe(0.2)) front['parent'] = pick(posts)
    if (maybe(0.15)) front['remote'] = true
    if (maybe(0.2)) front['image'] = pick([`${up}img/p.png`, `${up}img/q.png`])
    if (maybe(0.2)) front['maybeImage'] = `${up}../../shared/s.png`
    if (maybe(0.2)) front['watch'] = `${up}../../shared/watched.txt`
    if (maybe(0.2)) front['cache'] = true
    if (maybe(0.3)) front['order'] = upTo(4)
    if (maybe(0.12)) front['draft'] = true
    if (maybe(0.06)) front['skip'] = true
    if (maybe(0.06)) front['unknwon'] = 1
    // A document is JSON under a key per line, which YAML reads as it is.
    const lines = Object.entries(front).map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    if (maybe(0.03)) lines.push('[broken')
    return {
      do: 'write',
      path: `content/posts/${id}${maybe(0.12) ? '/index' : ''}.md`,
      text: `---\n${lines.join('\n')}\n---\nbody ${upTo(3)}\n`
    }
  }
  const team = (): Step => {
    const people = Array.from({ length: 1 + upTo(2) }, () => ({
      name: maybe(0.06) ? 7 : `N${upTo(4)}`,
      ...(maybe(0.3) ? { tag: pick(['x', 'y', 'z']) } : {}),
      ...(maybe(0.2) ? { mentor: pick(authors) } : {})
    }))
    const text = JSON.stringify(maybe(0.1) ? people[0] : people)
    return { do: 'write', path: 'content/authors/team.json', text }
  }
  const remote = (): Step => {
    const records = ['r1', 'r2', 'r3']
      .filter(() => maybe(0.6))
      .map(id => ({ id, ...(maybe(0.4) ? { author: pick(authors) } : {}) }))
    return {
      do: 'write',
      path: 'remote.json',
      text: maybe(0.1) ? 'down' : JSON.stringify(records)
    }
  }
  const config = (): Step => ({
    do: 'config',
    change: pick<Partial<Options>>([
      { sort: maybe(0.5) },
      { heavy: pick(['', 'title', 'content']) },
      { version: upTo(3) },
      { policy: pick(['fail', 'warn', 'skip', 'ignore']) },
      { format: pick(['modules', 'bundle']) },
      { assetsName: pick(['[name]-[hash:8].[ext]', '[name].[ext]']) },
      { collections: pick([OPTIONS.collections, 'tags, remote, authors, settings, posts']) },
      { broken: maybe(0.5) }
    ])
  })

  const kinds: [number, () => Step][] = [
    [36, post],
    [8, () => ({ do: 'remove', path: `content/posts/${pick(posts)}.md` })],
    [
      6,
      () => ({
        do: 'move',
        from: `content/posts/${pick(posts)}.md`,
        // `A` and `a/index`: a rename by case alone, and to an id that is taken.
        to: `content/posts/${pick([...posts, 'g', 'a/index', 'A', 'B'])}.md`
      })
    ],
    [3, () => ({ do: 'move', from: 'content/posts/dir', to: 'content/posts/other' })],
    [2, () => ({ do: 'move', from: 'content/posts/other', to: 'content/posts/dir' })],
    [8, team],
    [5, () => writeOrRemove(`content/authors/${pick(['ann', 'bob'])}.yaml`, `name: P${upTo(3)}\n`)],
    [
      8,
      () =>
        writeOrRemove(
          `content/tags/${pick(['x', 'y', 'z'])}.yaml`,
          `label: ${maybe(0.05) ? '1' : `L${upTo(3)}`}\n${maybe(0.15) ? 'hide: true\n' : ''}`
        )
    ],
    [3, () => writeOrRemove(`content/settings/${pick(['site', 'two'])}.yaml`, `site: S${upTo(3)}`)],
    [
      6,
      () =>
        writeOrRemove(
          pick(['content/posts/img/p.png', 'content/posts/img/q.png', 'shared/s.png']),
          `image ${upTo(4)}`
        )
    ],
    [4, () => writeOrRemove('shared/watched.txt', pick(['text 1', 'text 2', 'bad']))],
    [4, remote],
    [
      2,
      () => ({ do: 'write', path: 'lib/helper.mjs', text: `export const VERSION = ${upTo(4)}\n` })
    ],
    [6, config],
    [2, () => ({ do: 'build beside', drafts: maybe(0.5) })],
    [1, () => ({ do: 'restart' })]
  ]
  let at = random() * kinds.reduce((sum, [weight]) => sum + weight, 0)
  return kinds.find(([weight]) => (at -= weight) < 0)![1]()
}

/** Every generated file and copied asset. */
async function outputOf(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const dir of ['.contentmap', 'public']) {
    const files = await readdir(join(root, dir), { recursive: true, withFileTypes: true }).catch(
      () => []
    )
    for (const file of files) {
      const path = join(file.parentPath, file.name)
      const name = relative(root, path)
      if (file.isFile() && !name.includes('.cache')) out[name] = await readFile(path, 'utf8')
    }
  }
  // A directory lists its files in no particular order on Linux.
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)))
}

/** The result as a reader sees it. The order of diagnostics is not promised. */
const reportOf = (result: BuildResult | undefined, root: string): unknown =>
  result && {
    documents: result.documents,
    scanned: result.scanned,
    drafts: result.drafts.found,
    diagnostics: result.diagnostics
      .map(d => [d.severity, d.code, d.file, d.documentId, d.message, d.hint].join(' | '))
      .map(line => line.replaceAll(root, '<root>'))
      .sort()
  }

/** A project with a dev session running on it. */
class Session {
  readonly root: string
  #options = OPTIONS
  #builder!: Builder
  #watcher = Object.assign(new EventEmitter(), { add: () => {}, unwatch: () => {} })
  #classify!: (path: string) => unknown
  #result: BuildResult | undefined
  #settled: () => void = () => {}

  constructor(root: string) {
    this.root = root
  }

  async start(): Promise<void> {
    this.#watcher.removeAllListeners()
    this.#builder = createBuilder({ root: this.root })
    this.#result = await this.#builder.build().catch(() => undefined)
    this.#builder.on(event => {
      if (event.type === 'build:end') this.#result = event.result
      const failed = event.type === 'log' && /^(?:rebuild|config reload) failed/.test(event.message)
      if (failed) this.#result = undefined
      if (failed || event.type === 'build:end') this.#settled()
    })
    const watcher = this.#watcher as unknown as FSWatcher
    const handle = await this.#builder.watch({ watcher, debounce: 0 })
    this.#classify = path => handle.classify(path)
  }

  close(): Promise<void> {
    return this.#builder.close()
  }

  /** Make one change on disk. Returns the paths a watcher would report. */
  async change(step: Step): Promise<string[]> {
    const at = (path: string): string => join(this.root, path)
    switch (step.do) {
      case 'write':
        await mkdir(dirname(at(step.path)), { recursive: true })
        await writeFile(at(step.path), step.text)
        return [at(step.path)]
      case 'remove': {
        const existed = existsSync(at(step.path))
        await rm(at(step.path), { force: true })
        return existed ? [at(step.path)] : []
      }
      case 'move': {
        const [from, to] = [at(step.from), at(step.to)]
        const folder = !step.from.endsWith('.md')
        if (!existsSync(from) || (folder && existsSync(to))) return []
        const files = folder ? await readdir(from) : ['']
        await mkdir(dirname(to), { recursive: true })
        await rename(from, to)
        return files.flatMap(file => [join(from, file), join(to, file)])
      }
      case 'config':
        this.#options = { ...this.#options, ...step.change }
        return await this.change({
          do: 'write',
          path: 'contentmap.config.mjs',
          text: configOf(this.#options)
        })
      case 'build beside': {
        const other = createBuilder({ root: this.root, drafts: step.drafts })
        await other.build().catch(() => {})
        await other.close()
        return await this.change({
          do: 'write',
          path: 'content/tags/y.yaml',
          text: `label: beside ${String(step.drafts)}`
        })
      }
      case 'restart':
        if (this.#options.broken) return []
        await this.close()
        await this.start()
        return []
    }
  }

  /** Tell the session what changed, as its watcher would, and wait for it. */
  async tell(changed: readonly string[]): Promise<void> {
    // By the name on disk: `a.md` written over `A.md` is `A.md` on macOS.
    const paths = changed.map(path => (existsSync(path) ? realpathSync.native(path) : path))
    if (paths.some(path => this.#classify(path) !== undefined)) {
      const settled = new Promise<void>(resolve => (this.#settled = resolve))
      for (const path of paths) {
        this.#watcher.emit('all', existsSync(path) ? 'change' : 'unlink', path)
      }
      await settled
    }
    if (paths.includes(join(this.root, 'remote.json'))) {
      await this.#builder.refreshContent().catch(() => {})
    }
  }

  /** What this session has, beside what a first build of its files gives. */
  async compare(): Promise<{ live: unknown; clean: unknown } | undefined> {
    // Nothing to compare with: the session keeps what it had.
    if (this.#options.broken) return undefined
    const root = `${this.root}-clean`
    await cp(this.root, root, {
      recursive: true,
      filter: path => !['.contentmap', 'public'].includes(relative(this.root, path))
    })
    const builder = createBuilder({ root })
    const result = await builder.build().catch(() => undefined)
    await builder.close()
    const clean = { output: await outputOf(root), report: reportOf(result, root) }
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
    return {
      live: { output: await outputOf(this.root), report: reportOf(this.#result, this.root) },
      clean
    }
  }
}

let projects = 0

/** The first batch after which the two differ. The steps of a batch arrive at once. */
async function firstDifference(
  dir: string,
  batches: readonly (readonly Step[])[]
): Promise<{ after: number; live: unknown; clean: unknown } | undefined> {
  const session = new Session(join(dir, `project-${projects++}`))
  for (const step of [...START, { do: 'config', change: {} } as const]) await session.change(step)
  await session.start()
  try {
    for (const [index, batch] of batches.entries()) {
      const changed: string[] = []
      for (const step of batch) changed.push(...(await session.change(step)))
      await session.tell(changed)
      const both = await session.compare()
      if (both && JSON.stringify(both.live) !== JSON.stringify(both.clean)) {
        return { after: index + 1, ...both }
      }
    }
    return undefined
  } finally {
    await session.close()
  }
}

/** Leave out every step that is not needed for the two to differ. */
async function reduced(dir: string, batches: readonly (readonly Step[])[]): Promise<Step[][]> {
  let best = batches.map(batch => [...batch])
  for (let i = best.length - 1; i >= 0; i--) {
    for (let j = best[i]!.length - 1; j >= 0; j--) {
      const without = best.with(i, best[i]!.toSpliced(j, 1))
      if (await firstDifference(dir, without)) best = without
    }
  }
  return best.filter(batch => batch.length > 0)
}

describe('a dev session and a clean build agree', { timeout: 60_000 }, () => {
  const check = async (dir: string, seed: number, count: number, size = 1): Promise<void> => {
    const random = randomFrom(seed)
    const batches = Array.from({ length: count }, () =>
      Array.from({ length: size }, () => randomStep(random))
    )
    const found = await firstDifference(dir, batches)
    if (!found) return
    const cause = await reduced(dir, batches.slice(0, found.after))
    const both = (await firstDifference(dir, cause)) ?? found
    const listed = cause.map(batch => batch.map(step => JSON.stringify(step)).join('\n    '))
    const message = `seed ${seed}, after these steps:\n  - ${listed.join('\n  - ')}\n`
    expect(both.live, message).toEqual(both.clean)
  }

  for (const seed of [1, 2, 3, 4, 5]) {
    fixtureTest(`after each of 30 edits, seed ${seed}`, async ({ fixture }) => {
      await check(fixture.dir, seed, 30)
    })
  }

  for (const seed of [6, 7]) {
    fixtureTest(`when edits arrive three at a time, seed ${seed}`, async ({ fixture }) => {
      await check(fixture.dir, seed, 15, 3)
    })
  }
})
