import { parseArgs } from 'node:util'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { detect } from './detect.ts'
import { renderNotes } from './emit.ts'
import { migrate } from './index.ts'

const HELP = `
contentmap-migrate — turn a contentlayer2, velite or content-collections config into a contentmap one

Usage
  npx @contentmap/migrate [options]

Options
      --root <path>     Project directory (default: cwd)
  -o, --out <path>      Where to write (default: contentmap.config.ts)
      --report <path>   Where to write the notes (default: CONTENTMAP-MIGRATION.md)
      --force           Overwrite an existing config, or a file at --report
      --dry-run         Print the result, write nothing
  -h, --help            Show this message
`.trim()

/**
 * The command, as a function.
 *
 * Kept out of the bin entry so that importing it runs nothing: the entry
 * point has to run unconditionally (see cli.ts), and a module that does work
 * on import printed "no config found" into every test run that loaded it.
 */
export async function run(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let values
  try {
    ;({ values } = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        root: { type: 'string' },
        out: { type: 'string', short: 'o' },
        report: { type: 'string' },
        force: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }
      }
    }))
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${HELP}\n`)
    return 1
  }

  if (values.help === true) {
    process.stdout.write(`${HELP}\n`)
    return 0
  }

  const root = values.root ?? process.cwd()
  const found = await detect(root)
  if (!found) {
    process.stderr.write(
      'No contentlayer, velite or content-collections config found.\n' +
        'Looked for contentlayer.config.*, velite.config.* and content-collections.* in ' +
        `${root}\n`
    )
    return 1
  }

  // `resolve`, not `join`: an absolute --out is a path, not a name under root.
  const outPath = resolve(root, values.out ?? 'contentmap.config.ts')
  const reportPath = resolve(root, values.report ?? 'CONTENTMAP-MIGRATION.md')

  // Where the config lands decides how carried relative imports are spelled.
  const result = migrate(found.source, found.tool, found.path, { outFile: outPath })
  process.stdout.write(
    `Found a ${found.name} config at ${relative(root, found.path)}\n` +
      `Translated ${result.collections.length} collection(s): ${result.collections.join(', ')}\n\n`
  )

  const report = renderNotes(result.notes)

  if (values['dry-run'] === true) {
    process.stdout.write(`${result.config}\n`)
    process.stdout.write(`${report}\n`)
    return 0
  }

  // The report says the original was not modified, and nothing else stops
  // `--report velite.config.ts`, or `-o` onto it with --force, replacing it.
  const original = resolve(found.path)
  for (const [flag, path] of [
    ['--out', outPath],
    ['--report', reportPath]
  ] as const) {
    if (path === original) {
      process.stderr.write(`${flag} ${path} is the original config. Write somewhere else.\n`)
      return 1
    }
  }
  if (outPath === reportPath) {
    process.stderr.write(`--out and --report are both ${outPath}. Give them different paths.\n`)
    return 1
  }

  if (values.force !== true && (await exists(outPath))) {
    process.stderr.write(
      `${outPath} already exists. Pass --force to replace it, or --dry-run to see the result.\n`
    )
    return 1
  }

  // Only the config was checked, so `--report README.md` replaced the README.
  // A report from an earlier run is replaced as it always was.
  if (values.force !== true && (await exists(reportPath)) && !(await isReport(reportPath))) {
    process.stderr.write(
      `${reportPath} already exists and is not a migration report. ` +
        'Pass --report with another path, or --force to replace it.\n'
    )
    return 1
  }

  // `-o config/contentmap.config.ts` before config/ exists failed with ENOENT.
  await mkdir(dirname(outPath), { recursive: true })
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(outPath, result.config, 'utf8')
  await writeFile(
    reportPath,
    `${REPORT_TITLE}${found.name}\n\n` +
      `Generated from \`${relative(root, found.path)}\`. ` +
      'Your original config was not modified.\n\n' +
      report,
    'utf8'
  )

  process.stdout.write(`  + ${relative(root, outPath)}\n  + ${relative(root, reportPath)}\n\n`)
  const counts = {
    unsupported: result.notes.filter(n => n.kind === 'unsupported').length,
    manual: result.notes.filter(n => n.kind === 'manual').length,
    review: result.notes.filter(n => n.kind === 'review').length
  }
  if (result.notes.length > 0) {
    process.stdout.write(
      `  ${counts.unsupported} unsupported, ${counts.manual} needing hand-editing, ` +
        `${counts.review} worth reviewing — see ${relative(root, reportPath)}\n\n`
    )
  }
  const project = await projectPackages(root)
  const install = [...result.install, ...(project.adapter ? [project.adapter] : [])]
  process.stdout.write(`  Install: npm i ${install.join(' ')}\n`)
  if (project.remove.length > 0) {
    process.stdout.write(`  Remove:  npm rm ${project.remove.join(' ')}\n`)
  }
  // contentmap looks for its config beside where it runs, by its usual name.
  // Forward slashes: every Windows shell passes them through to Node, where
  // Git Bash reads `config\contentmap.config.ts` as `configcontentmap.config.ts`.
  const elsewhere = outPath !== resolve(root, 'contentmap.config.ts')
  const command = relative(root, outPath).split(sep).join('/')
  process.stdout.write(`  Then:    npx contentmap build${elsewhere ? ` --config ${command}` : ''}\n`)
  // The original config is deliberately left alone, and a project that
  // type-checks its own files — `next build` does — fails on it until it goes.
  process.stdout.write(
    `  Finally: delete ${relative(root, found.path)} once the build passes\n`
  )
  return 0
}

/** The framework integration a project needs, keyed by what it already has. */
const ADAPTERS: [string, string][] = [
  ['next', '@contentmap/next'],
  ['nuxt', '@contentmap/nuxt'],
  ['astro', '@contentmap/astro'],
  ['vite', '@contentmap/vite'],
  ['webpack', '@contentmap/webpack']
]

/** Packages the migration replaces, which the project can uninstall. */
const REPLACED = [
  'contentlayer',
  'contentlayer2',
  'next-contentlayer',
  'next-contentlayer2',
  'velite',
  '@content-collections/core',
  '@content-collections/cli',
  '@content-collections/next',
  '@content-collections/mdx',
  '@content-collections/markdown',
  '@content-collections/vite'
]

async function projectPackages(root: string): Promise<{ adapter?: string; remove: string[] }> {
  const manifest = await readFile(join(root, 'package.json'), 'utf8')
    .then(
      text =>
        // npm reads past a byte order mark, which JSON.parse does not.
        JSON.parse(text.replace(/^\uFEFF/, '')) as {
          dependencies?: Record<string, string>
          devDependencies?: Record<string, string>
        } | null
    )
    // None there, or not JSON. The config is written by now, and this only
    // words the advice under it, so it is no reason to end in a stack trace.
    .catch(() => undefined)
  if (!manifest) return { remove: [] }
  const deps = { ...manifest.dependencies, ...manifest.devDependencies }
  const adapter = ADAPTERS.find(([name]) => deps[name] !== undefined)?.[1]
  return {
    ...(adapter === undefined ? {} : { adapter }),
    remove: REPLACED.filter(name => deps[name] !== undefined)
  }
}

/** How every report starts, and how one is told from a file of the user's. */
const REPORT_TITLE = '# Migrating from '

async function isReport(path: string): Promise<boolean> {
  return readFile(path, 'utf8').then(
    text => text.startsWith(REPORT_TITLE),
    () => false
  )
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false
  )
}
