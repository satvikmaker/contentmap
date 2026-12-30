import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { CONFIG_NAMES } from '../config/resolve.ts'
import { relPosix } from '../utils/paths.ts'

export interface InitOptions {
  root: string
  /** Overwrite files that already exist. */
  force?: boolean
}

export interface InitResult {
  created: string[]
  updated: string[]
  skipped: string[]
  detected: string
  notes: string[]
  /** Packages the generated config needs that the project does not have yet. */
  install: string[]
}

interface Detected {
  name: string
  contentDir: string
  hint: string
  /** Integration package for this framework, if it needs one. */
  integration?: string
}

/**
 * Scaffold a project.
 *
 * Never overwrites without `--force`. A config file is something people edit,
 * and silently replacing one is worse than doing nothing — velite documents an
 * `init` command it never shipped, which at least fails honestly.
 */
export async function init(options: InitOptions): Promise<InitResult> {
  const { root, force = false } = options
  const result: InitResult = {
    created: [],
    updated: [],
    skipped: [],
    detected: '',
    notes: [],
    install: []
  }

  const pkg = await readJson(join(root, 'package.json'))
  // A Deno project may have no package.json at all: `deno add npm:astro`
  // records the dependency in deno.json's imports instead.
  const denoConfig = await readJson(join(root, 'deno.json'))
  const installed = dependencyNames(pkg, denoConfig)
  const detected = detect(installed)
  result.detected = detected.name
  result.notes.push(detected.hint)

  // Any of the names a build looks for. A `contentmap.config.mjs` was not
  // noticed, and the new `.ts` beside it, which a build takes first, silently
  // replaced it.
  const present: string[] = []
  for (const name of CONFIG_NAMES) if (await exists(join(root, name))) present.push(name)
  const existing = present[0]
  if (!force && existing !== undefined) {
    result.skipped.push(existing)
  } else {
    // Over the one a build uses: a second config would leave two to choose from.
    const name = existing ?? 'contentmap.config.ts'
    await writeFile(join(root, name), configTemplate(detected.contentDir), 'utf8')
    result.created.push(name)
  }

  const samplePath = join(root, detected.contentDir, 'posts', 'hello-world.md')
  if (!force && (await exists(samplePath))) {
    result.skipped.push(relativeName(detected.contentDir, 'posts/hello-world.md'))
  } else {
    await mkdir(join(root, detected.contentDir, 'posts'), { recursive: true })
    await writeFile(samplePath, SAMPLE, 'utf8')
    result.created.push(relativeName(detected.contentDir, 'posts/hello-world.md'))
  }

  // Deno reads no tsconfig paths: its import map is where the alias goes, and
  // it serves both the runtime and type checking, which finds the index.d.ts
  // written beside index.js.
  const deno = await addDenoImport(root)
  if (deno.status === 'added') result.updated.push(deno.file)

  // Asked for only when it is missing: a second init used to ask again for
  // the alias the first one had already added.
  const alias = await addTsconfigPath(root)
  if (alias === 'added') result.updated.push('tsconfig.json')
  else if (alias === 'inherited') {
    // SvelteKit's and Nuxt's own hints say where the alias goes for them.
    if (detected.integration === undefined || detected.name === 'Vite') {
      result.notes.push(
        'tsconfig.json inherits its "paths", and an entry of its own would replace them all. Add "contentmap/generated" beside them, in the file it extends.'
      )
    }
  } else if (alias === 'missing' && deno.status === 'missing') {
    result.notes.push(
      process.versions['deno'] === undefined
        ? 'Add "contentmap/generated": ["./.contentmap"] to compilerOptions.paths.'
        : 'Add "contentmap/generated": "./.contentmap/index.js" to "imports" in deno.json.'
    )
  }

  if (await addGitignore(root)) result.updated.push('.gitignore')

  // The generated config imports contentmap and zod, and the framework needs
  // its integration. Scaffolding a project that cannot build, then failing on
  // the next command with "Cannot find module 'zod'", is a worse first run than
  // one extra line of output.
  for (const name of ['contentmap', 'zod', detected.integration]) {
    if (name !== undefined && !installed.has(name)) result.install.push(name)
  }

  return result
}

function dependencyNames(
  pkg: Record<string, unknown> | undefined,
  denoConfig: Record<string, unknown> | undefined
): Set<string> {
  return new Set(
    Object.keys({
      ...(pkg?.['dependencies'] as Record<string, string> | undefined),
      ...(pkg?.['devDependencies'] as Record<string, string> | undefined),
      ...(denoConfig?.['imports'] as Record<string, string> | undefined)
    })
  )
}

function detect(deps: ReadonlySet<string>): Detected {
  const has = (name: string): boolean => deps.has(name)

  if (has('next')) {
    return {
      name: 'Next.js',
      integration: '@contentmap/next',
      contentDir: 'content',
      hint: 'Wrap next.config with withContentmap from @contentmap/next. Works on Turbopack and webpack.'
    }
  }
  if (has('nuxt')) {
    return {
      name: 'Nuxt',
      integration: '@contentmap/nuxt',
      contentDir: 'content',
      hint: 'Add @contentmap/nuxt to `modules` in nuxt.config.'
    }
  }
  if (has('astro')) {
    return {
      name: 'Astro',
      integration: '@contentmap/astro',
      contentDir: 'src/content',
      hint: 'Use contentmapLoader() from @contentmap/astro as a collection loader in src/content.config.ts.'
    }
  }
  if (has('@sveltejs/kit')) {
    return {
      name: 'SvelteKit',
      integration: '@contentmap/vite',
      contentDir: 'content',
      hint: 'Add contentmap() from @contentmap/vite to plugins, and alias contentmap/generated in svelte.config.js kit.alias.'
    }
  }
  if (has('vite')) {
    return {
      name: 'Vite',
      integration: '@contentmap/vite',
      contentDir: 'content',
      hint: 'Add contentmap() from @contentmap/vite to plugins in vite.config.'
    }
  }
  return {
    name: 'no framework detected',
    contentDir: 'content',
    hint: 'Run `contentmap build` directly, or add it to your build script.'
  }
}

function configTemplate(contentDir: string): string {
  return `import { defineCollection, defineConfig } from 'contentmap'
import { z } from 'zod'

const posts = defineCollection({
  name: 'posts',
  directory: '${contentDir}/posts',
  include: '**/*.md',
  schema: z.object({
    title: z.string(),
    date: z.coerce.date(),
    draft: z.boolean().default(false)
  }),
  // In \`contentmap dev\`, left out of \`contentmap build\`.
  draft: doc => doc.draft,
  transform: (doc, ctx) => ({
    ...doc,
    slug: ctx.meta.slug
  })
})

export default defineConfig({
  collections: { posts }
})
`
}

const SAMPLE = `---
title: Hello world
date: 2026-01-01
---

Your first document. Run \`contentmap build\`, then import it:

\`\`\`ts
import { posts } from 'contentmap/generated'

const recent = posts.select('title', 'slug').sortBy('date', 'desc').limit(5).all()
\`\`\`
`

/**
 * Register the path alias.
 *
 * Editing tsconfig by hand is the step people most often miss, and every
 * bundler in this space resolves generated output through it — including
 * Turbopack, which supports no plugins at all.
 */
async function addTsconfigPath(
  root: string
): Promise<'added' | 'present' | 'inherited' | 'missing'> {
  const path = join(root, 'tsconfig.json')
  const source = await readText(path)
  if (source === undefined) return 'missing'
  if (source.includes('contentmap/generated')) return 'present'

  // Rewritten textually rather than reparsed, so comments and formatting in a
  // hand-maintained tsconfig survive.
  const code = withoutComments(source)
  // TypeScript reads `paths` from `baseUrl` when there is one. With "./src",
  // the alias led to a folder in there that does not exist.
  const baseUrl = /"baseUrl"\s*:\s*"([^"$]*)"/.exec(code)?.[1] ?? '.'
  const output = relPosix(resolve(root, baseUrl), join(root, '.contentmap'))
  const target = output.startsWith('../') ? output : `./${output}`
  const withPaths = /"paths"\s*:\s*\{/.exec(code)
  if (withPaths) {
    const at = withPaths.index + withPaths[0].length
    const rest = source.slice(at)
    const patched = `${source.slice(0, at)}\n      "contentmap/generated": ["${target}"]${commaBefore(code.slice(at))}${rest}`
    await writeFile(path, patched, 'utf8')
    return 'added'
  }
  // TypeScript does not merge `paths`: one here would drop every alias the
  // extended file defines, `$lib` in a SvelteKit project among them.
  if (await inheritsPaths(path, code)) return 'inherited'

  const withCompiler = /"compilerOptions"\s*:\s*\{/.exec(code)
  if (withCompiler) {
    const at = withCompiler.index + withCompiler[0].length
    const rest = source.slice(at)
    const patched = `${source.slice(0, at)}\n    "paths": {\n      "contentmap/generated": ["${target}"]\n    }${commaBefore(code.slice(at))}${rest}`
    await writeFile(path, patched, 'utf8')
    return 'added'
  }
  return 'missing'
}

/**
 * The text with its comments blanked out and everything else where it was.
 *
 * `tsc --init` writes `// "paths": {},` for its reader to uncomment. The alias
 * was put into that comment, over two lines, and the file no longer parsed.
 */
function withoutComments(source: string): string {
  return source.replace(/"(?:\\.|[^"\\])*"|\/\/.*|\/\*[\s\S]*?\*\//g, part =>
    part.startsWith('"') ? part : part.replace(/[^\r\n]/g, ' ')
  )
}

/** None before an empty object's closing brace, which is not valid JSON. */
const commaBefore = (rest: string): string => (/^\s*\}/.test(rest) ? '' : ',')

/** A tsconfig whose `extends` leads, through local files, to one with `paths`. */
async function inheritsPaths(path: string, source: string, depth = 0): Promise<boolean> {
  const list = /"extends"\s*:\s*(\[[^\]]*\]|"[^"]*")/.exec(source)?.[1] ?? ''
  for (const [, target = ''] of list.matchAll(/"([^"]*)"/g)) {
    // A package's, such as `astro/tsconfigs/strict`: those define none.
    if (!target.startsWith('.') || depth > 5) continue
    // Written by the framework, with its aliases, and absent until it has run.
    if (/^\.\/\.(?:svelte-kit|nuxt)\//.test(target)) return true
    const file = join(dirname(path), target.endsWith('.json') ? target : `${target}.json`)
    const text = await readText(file)
    if (text === undefined) continue
    const extended = withoutComments(text)
    if (/"paths"\s*:/.test(extended)) return true
    if (await inheritsPaths(file, extended, depth + 1)) return true
  }
  return false
}

/**
 * Register the alias in a Deno project's import map.
 *
 * Only in a deno.json or deno.jsonc that exists: creating one would change how
 * Deno treats a project that runs on package.json alone. Textual, like the
 * tsconfig edit, so comments in a deno.jsonc survive.
 */
async function addDenoImport(
  root: string
): Promise<{ status: 'added' | 'present' | 'missing'; file: string }> {
  for (const file of ['deno.json', 'deno.jsonc']) {
    const path = join(root, file)
    const source = await readText(path)
    if (source === undefined) continue
    if (source.includes('contentmap/generated')) return { status: 'present', file }

    const entry = '"contentmap/generated": "./.contentmap/index.js"'
    const code = withoutComments(source)
    const withImports = /"imports"\s*:\s*\{/.exec(code)
    const open = /^\s*\{/.exec(code)
    let patched: string | undefined
    if (withImports) {
      const at = withImports.index + withImports[0].length
      const rest = source.slice(at)
      patched = `${source.slice(0, at)}\n    ${entry}${commaBefore(code.slice(at))}${rest}`
    } else if (open) {
      const at = open.index + open[0].length
      const rest = source.slice(at)
      patched = `${source.slice(0, at)}\n  "imports": {\n    ${entry}\n  }${commaBefore(code.slice(at))}${rest}`
    }
    if (patched === undefined) return { status: 'missing', file }
    await writeFile(path, patched, 'utf8')
    return { status: 'added', file }
  }
  return { status: 'missing', file: 'deno.json' }
}

async function addGitignore(root: string): Promise<boolean> {
  const path = join(root, '.gitignore')
  const source = (await readText(path)) ?? ''
  if (source.split(/\r?\n/).some(line => /^\/?\.contentmap\/?$/.test(line.trim()))) return false
  const next = source.endsWith('\n') || source === '' ? source : `${source}\n`
  await writeFile(path, `${next}\n# contentmap generated output\n.contentmap\n`, 'utf8')
  return true
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  const text = await readText(path)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return undefined
  }
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function relativeName(dir: string, rest: string): string {
  return `${dir}/${rest}`
}
