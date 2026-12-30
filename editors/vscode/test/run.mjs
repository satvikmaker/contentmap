// Try the built extension in a real VS Code: `pnpm --filter contentmap-vscode test`.
// It opens a window of its own for a few seconds, with an empty profile, so
// nobody's settings or extensions are touched. Not part of CI, which has no
// editor. VSCODE names another one, such as Cursor's binary.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const PLACES = [
  process.env.VSCODE,
  '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
  '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
  '/usr/share/code/code'
]
const editor = PLACES.find(path => path && existsSync(path))
if (!editor) throw new Error('No VS Code found. Set VSCODE to its binary.')

const extension = resolve(import.meta.dirname, '..')

// Without a server that starts, the window would only be silent.
await import('./start.mjs')

const dir = await realpath(await mkdtemp(join(tmpdir(), 'cm-vsc-')))
const project = join(dir, 'site')
const schemas = join(project, '.contentmap/json-schema')
await mkdir(schemas, { recursive: true })
await mkdir(join(project, 'content'))
// What a build writes for `kind: z.enum(['post', 'note'])` and a title.
await writeFile(
  join(schemas, 'schema-map.json'),
  JSON.stringify({
    version: 1,
    root: '../..',
    onValidationError: 'fail',
    onUnknownField: 'warn',
    collections: [
      {
        name: 'posts',
        typeName: 'Post',
        schema: 'posts.json',
        directory: 'content',
        include: ['**/*.{md,mdx}'],
        exclude: [],
        dropsUnknownFields: true
      }
    ]
  })
)
await writeFile(
  join(schemas, 'posts.json'),
  JSON.stringify({
    type: 'object',
    properties: {
      title: { type: 'string', description: 'The headline' },
      kind: { type: 'string', enum: ['post', 'note'] }
    },
    required: ['title', 'kind']
  })
)
// What starts the extension in a project with no Markdown open.
await writeFile(join(project, 'contentmap.config.ts'), '')
await writeFile(join(project, 'content/a.md'), '---\n\n---\n\n')
await writeFile(join(project, 'content/empty.md'), '')
await writeFile(join(project, 'content/b.mdx'), '---\ntitle: 1\nknid: post\n---\n')

const child = spawn(
  editor,
  [
    project,
    `--extensionDevelopmentPath=${extension}`,
    `--extensionTestsPath=${join(import.meta.dirname, 'suite.cjs')}`,
    `--user-data-dir=${join(dir, 'user')}`,
    `--extensions-dir=${join(dir, 'extensions')}`,
    '--disable-extensions',
    '--disable-telemetry',
    '--disable-updates',
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes'
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] }
)
let output = ''
for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => (output += chunk))
const limit = setTimeout(() => child.kill(), 60_000)
const code = await new Promise(done => child.on('exit', done))
clearTimeout(limit)
await rm(dir, { recursive: true, force: true, maxRetries: 5 })
const lines = output.split('\n').filter(line => /^(ok|not ok|#)/.test(line))
console.log(lines.join('\n') || output)
process.exitCode = code === 0 && lines.some(line => line.startsWith('ok')) ? 0 : 1
