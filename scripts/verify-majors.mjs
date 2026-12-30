// A real production build on every framework major the integrations declare and
// the example applications do not install, and on the frameworks built on Vite
// that our docs have a setup for. Also the types, on every TypeScript we declare.
//
// Usage: node scripts/verify-majors.mjs [vite@5 next@14 …]
//
// The examples are on the newest of each. The rest of a peer range was only a
// promise, and the one for Vite 5, 6 and 7 was broken for months: the
// vite.config.ts in our README did not type-check there.
//
// Each application is an example with its framework replaced, or a small Vite
// one, in a project outside this repository with the packages as npm would
// publish them. What has to be true is what check-hook.mjs asks of the
// examples: the build ran contentmap, the posts are in the site, and the draft
// is not.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..')
const windows = process.platform === 'win32'

const POSTS = `import { posts } from 'contentmap/generated'
const cards = posts.select('title', 'slug').sortBy('date', 'desc').all()`
const LIST = '<ul>{cards.map(post => <li key={post.slug}>{post.title}</li>)}</ul>'

/** There is no Vite example, since a real `vite build` has a script of its own. */
const VITE = {
  'index.html': '<!doctype html><ul></ul><script type="module" src="/main.ts"></script>',
  'main.ts': `${POSTS}
for (const { title } of cards) document.querySelector('ul')!.append(title)
`,
  'vite.config.ts': `import { defineConfig } from 'vite'
import { contentmap } from '@contentmap/vite'

export default defineConfig({ plugins: [contentmap()] })
`,
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      module: 'preserve',
      moduleResolution: 'bundler',
      target: 'es2022',
      lib: ['es2023', 'dom'],
      strict: true,
      skipLibCheck: true,
      types: ['node']
    },
    include: ['vite.config.ts', 'contentmap.config.ts']
  })
}

const SVELTEKIT = {
  'src/app.html':
    '<!doctype html><html><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>',
  'src/routes/+page.js': 'export const prerender = true\n',
  'src/routes/+page.svelte': `<script>
${POSTS}
</script>

<ul>{#each cards as post (post.slug)}<li>{post.title}</li>{/each}</ul>
`,
  'vite.config.ts': `import { sveltekit } from '@sveltejs/kit/vite'
import { defineConfig } from 'vite'
import contentmap from '@contentmap/vite'

export default defineConfig({
  plugins: [contentmap(), sveltekit({ alias: { 'contentmap/generated': '.contentmap' } })]
})
`
}
const SVELTEKIT_2 = {
  ...SVELTEKIT,
  'svelte.config.js':
    "export default { kit: { alias: { 'contentmap/generated': '.contentmap' } } }\n",
  'vite.config.ts': SVELTEKIT['vite.config.ts'].replace(/sveltekit\(\{.*\}\)/, 'sveltekit()')
}

const REACT_ROUTER = {
  'app/root.tsx': `import { Outlet, Scripts } from 'react-router'
export default function App() {
  return <html><body><Outlet /><Scripts /></body></html>
}
`,
  'app/routes.ts': `import { index } from '@react-router/dev/routes'
export default [index('home.tsx')]
`,
  'app/home.tsx': `${POSTS}
export default function Home() { return ${LIST} }
`,
  'vite.config.ts': `import { reactRouter } from '@react-router/dev/vite'
import { defineConfig } from 'vite'
import contentmap from '@contentmap/vite'

export default defineConfig({ plugins: [contentmap(), reactRouter()] })
`
}

const TANSTACK_START = {
  'src/router.tsx': `import { createRouter } from '@tanstack/react-router'
import { routeTree } from './routeTree.gen'
export const getRouter = () => createRouter({ routeTree })
`,
  'src/routes/__root.tsx': `import { createRootRoute, HeadContent, Outlet, Scripts } from '@tanstack/react-router'
export const Route = createRootRoute({
  component: () => <html><head><HeadContent /></head><body><Outlet /><Scripts /></body></html>
})
`,
  'src/routes/index.tsx': `import { createFileRoute } from '@tanstack/react-router'
${POSTS}
export const Route = createFileRoute('/')({ component: () => ${LIST} })
`,
  'vite.config.ts': `import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import contentmap from '@contentmap/vite'

export default defineConfig({ plugins: [contentmap(), tanstackStart(), viteReact()] })
`
}

const react = major => ({
  react: `^${major}`,
  'react-dom': `^${major}`,
  '@types/react': `^${major}`,
  '@types/node': '^22',
  typescript: '^5.9.3'
})
const next = (major, reactMajor) => ({
  example: 'next',
  dependencies: { next: `^${major}`, ...react(reactMajor) },
  // next.config.ts is from Next 15 on.
  ...(major < 15 ? { prepare: plainNextConfig } : {}),
  build: [['next', 'build']]
})
const rspack = major => ({
  example: 'webpack',
  dependencies: { '@rspack/core': `^${major}`, '@rspack/cli': `^${major}` },
  prepare: root => rename(join(root, 'webpack.config.js'), join(root, 'rspack.config.js')),
  build: [['rspack', 'build', '--mode', 'production']]
})
const vite = major => ({
  example: 'vite',
  dependencies: { vite: `^${major}`, '@types/node': '^22', typescript: '^5.9.3' },
  prepare: root => write(root, VITE),
  // Vite does not check the types of its config, and an editor does.
  build: [
    ['tsc', '--noEmit'],
    ['vite', 'build']
  ]
})

/** A framework on Vite, with the vite.config.ts of our docs. */
const onVite = (example, files, dependencies) => ({
  example,
  integration: 'vite',
  dependencies,
  prepare: root => write(root, files),
  build: [[example === 'react-router' ? 'react-router' : 'vite', 'build']]
})
const sveltekit = (major, dependencies) =>
  onVite('sveltekit', major === 2 ? SVELTEKIT_2 : SVELTEKIT, {
    '@sveltejs/kit': `^${major}`,
    svelte: '^5',
    ...dependencies
  })
const reactRouter = major =>
  onVite('react-router', REACT_ROUTER, {
    '@react-router/dev': `^${major}`,
    '@react-router/node': `^${major}`,
    'react-router': `^${major}`,
    isbot: '^5',
    vite: `^${major}`,
    ...react(19)
  })

/** The types a user gets, checked by another compiler than the one that made them. */
const typescript = major => async root => {
  await mkdir(root, { recursive: true })
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ private: true, dependencies: { typescript: `^${major}` } })
  )
  await run('npm', INSTALL, root)
  const compiler = join(root, 'node_modules/typescript')
  await run(process.execPath, [join(repo, 'scripts/verify-types.mjs'), compiler], repo)
  return await versionIn(root, 'typescript')
}

const APPS = {
  'vite@5': vite(5),
  'vite@6': vite(6),
  'vite@7': vite(7),
  'next@13': next(13, 18),
  'next@14': next(14, 18),
  'next@15': next(15, 19),
  'nuxt@3': {
    example: 'nuxt',
    dependencies: { nuxt: '^3', vue: '^3.5' },
    build: [['nuxt', 'build']]
  },
  'astro@5': { example: 'astro', dependencies: { astro: '^5' }, build: [['astro', 'build']] },
  'astro@6': { example: 'astro', dependencies: { astro: '^6' }, build: [['astro', 'build']] },
  'rspack@1': rspack(1),
  'rspack@2': rspack(2),
  'sveltekit@2': sveltekit(2, { vite: '^7', '@sveltejs/vite-plugin-svelte': '^6' }),
  'sveltekit@3': sveltekit(3, { vite: '^8', '@sveltejs/vite-plugin-svelte': '^7' }),
  'react-router@7': reactRouter(7),
  'react-router@8': reactRouter(8),
  'typescript@6': typescript(6),
  'typescript@7': typescript(7),
  'tanstack-start': onVite('tanstack-start', TANSTACK_START, {
    '@tanstack/react-start': '^1',
    '@tanstack/react-router': '^1',
    '@vitejs/plugin-react': '^6',
    vite: '^8',
    ...react(19)
  })
}

const INSTALL = ['install', '--no-audit', '--no-fund', '--loglevel=error']

/** Made by an earlier build or install of the example. */
const SKIP = new Set(
  ['node_modules', 'dist', 'public', '.next', '.nuxt', '.output', '.astro', '.contentmap'].concat(
    '.DS_Store',
    'next-env.d.ts'
  )
)

const asked = process.argv.slice(2)
const unknown = asked.filter(name => !(name in APPS))
if (unknown.length > 0) {
  console.error(`Unknown: ${unknown.join(', ')}. Known: ${Object.keys(APPS).join(', ')}`)
  process.exit(2)
}

const { version } = JSON.parse(
  await readFile(join(repo, 'packages/contentmap/package.json'), 'utf8')
)
const work = await mkdtemp(join(tmpdir(), 'contentmap-majors-'))
let failures = 0
try {
  const packages = ['contentmap', 'vite', 'next', 'nuxt', 'astro', 'webpack']
  await Promise.all(
    packages.map(name =>
      run('pnpm', ['pack', '--pack-destination', work], join(repo, 'packages', name))
    )
  )
  const waiting = asked.length > 0 ? asked : Object.keys(APPS)
  // Three at a time: each is a bundler that would like every core.
  await Promise.all(
    [1, 2, 3].map(async () => {
      for (let name = waiting.shift(); name !== undefined; name = waiting.shift()) {
        const started = Date.now()
        try {
          const app = APPS[name]
          const framework = await (typeof app === 'function'
            ? app(join(work, name))
            : verify(name, app))
          console.log(`PASS  ${name} (${framework}, ${Math.round((Date.now() - started) / 1000)}s)`)
        } catch (error) {
          failures++
          console.log(
            `FAIL  ${name}\n${String(error.message).trim().split('\n').slice(-40).join('\n')}`
          )
        }
      }
    })
  )
} finally {
  await rm(work, { recursive: true, force: true, maxRetries: 5 })
}
console.log(failures === 0 ? '\nall passed' : `\n${failures} failed`)
process.exitCode = failures === 0 ? 0 : 1

/** Build one application. Resolves to the framework version it had. */
async function verify(name, { example, integration = example, dependencies, prepare, build }) {
  // check-hook.mjs knows where the site is by the name of the directory.
  const root = join(work, name, example)
  const from = join(repo, 'examples', example)
  if (existsSync(from)) {
    await cp(from, root, {
      recursive: true,
      filter: path => !SKIP.has(basename(path)) || path === from
    })
  } else await mkdir(root, { recursive: true })

  const packed = pkg =>
    `file:${join(work, `${pkg.replace('@', '').replace('/', '-')}-${version}.tgz`)}`
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'majors',
      private: true,
      ...(example === 'next' ? {} : { type: 'module' }),
      dependencies: {
        contentmap: packed('contentmap'),
        [`@contentmap/${integration}`]: packed(`@contentmap/${integration}`),
        zod: '^4.6.6',
        ...dependencies
      }
    })
  )
  await prepare?.(root)
  await run('npm', INSTALL, root)
  const check = join(repo, 'examples/check-hook.mjs')
  await run(process.execPath, [check, 'reset'], root)
  for (const [command, ...args] of build) {
    await run(join(root, 'node_modules/.bin', command), args, root)
  }
  await run(process.execPath, [check, 'verify'], root)
  const [framework] = Object.keys(dependencies)
  return await versionIn(root, framework)
}

async function versionIn(root, name) {
  const manifest = join(root, 'node_modules', name, 'package.json')
  return JSON.parse(await readFile(manifest, 'utf8')).version
}

async function plainNextConfig(root) {
  await rm(join(root, 'next.config.ts'))
  await writeFile(
    join(root, 'next.config.mjs'),
    "import { withContentmap } from '@contentmap/next'\n\nexport default withContentmap({})\n"
  )
}

/** An application with no example: the content and the config of one that has. */
async function write(root, files) {
  const astro = join(repo, 'examples/astro')
  await cp(join(astro, 'content'), join(root, 'content'), { recursive: true })
  await cp(join(astro, 'contentmap.config.ts'), join(root, 'contentmap.config.ts'))
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), text)
  }
}

function run(command, args, cwd) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd,
      shell: windows,
      env: {
        ...process.env,
        NO_COLOR: '1',
        CI: '1',
        ASTRO_TELEMETRY_DISABLED: '1',
        NEXT_TELEMETRY_DISABLED: '1',
        NUXT_TELEMETRY_DISABLED: '1'
      }
    })
    let output = ''
    child.stdout.on('data', chunk => (output += chunk))
    child.stderr.on('data', chunk => (output += chunk))
    const timer = setTimeout(() => child.kill('SIGKILL'), 300_000)
    child.on('error', fail)
    child.on('close', status => {
      clearTimeout(timer)
      if (status === 0) done(output)
      else fail(new Error(`${basename(command)} ${args.join(' ')}: exit ${status}\n${output}`))
    })
  })
}
