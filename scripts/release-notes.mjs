// The GitHub release for one version: its title and its notes.
//
//   node scripts/release-notes.mjs 1.2.1            notes as Markdown on stdout
//   node scripts/release-notes.mjs 1.2.1 --title    the release name only
//   node scripts/release-notes.mjs 1.2.1 --check    exit 1 if there is no hand-written file
//
// Notes come from .github/release-notes/<version>.md, written for people
// upgrading. A version without one still gets a release, built from the
// packages' CHANGELOG entries, so nothing is ever published blank — but the
// hand-written file is what makes a release readable, and --check lets CI ask
// for one.
import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..')
const slug = 'satvikmaker/contentmap'
const [version, flag] = process.argv.slice(2)

if (!version || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
  console.error('usage: node scripts/release-notes.mjs <version> [--title | --check]')
  process.exit(2)
}

const file = join(repo, '.github/release-notes', `${version}.md`)
const handWritten = existsSync(file)

if (flag === '--check') {
  if (!handWritten) {
    console.error(
      `No release notes for ${version}. Write .github/release-notes/${version}.md — see the README in that directory.`
    )
    process.exit(1)
  }
  process.exit(0)
}

/** Every package directory and the name it publishes under. */
async function packages() {
  const dirs = await readdir(join(repo, 'packages'))
  const out = []
  for (const dir of dirs.sort()) {
    const manifest = join(repo, 'packages', dir, 'package.json')
    if (!existsSync(manifest)) continue
    const pkg = JSON.parse(await readFile(manifest, 'utf8'))
    if (!pkg.private) out.push({ dir, name: pkg.name, version: pkg.version })
  }
  // contentmap first, then the scoped packages alphabetically.
  return out.sort((a, b) => (a.name === 'contentmap' ? -1 : b.name === 'contentmap' ? 1 : a.name.localeCompare(b.name)))
}

/** The `## <version>` section of a CHANGELOG, without dependency-bump noise. */
function changelogSection(text, v) {
  const start = text.indexOf(`\n## ${v}\n`)
  if (start === -1) return ''
  const rest = text.slice(start + 1)
  const end = rest.indexOf('\n## ', 4)
  const section = (end === -1 ? rest : rest.slice(0, end)).split('\n').slice(1)
  const kept = []
  let skipping = false
  for (const line of section) {
    if (/^- Updated dependencies/.test(line)) {
      skipping = true
      continue
    }
    if (skipping && /^\s+- /.test(line)) continue
    skipping = false
    // Changesets prefixes each entry with a commit hash; readers do not need it.
    kept.push(line.replace(/^- [0-9a-f]{7}: /, '- '))
  }
  const body = kept.join('\n').replace(/^### (Major|Minor|Patch) Changes\n+(?=### |$)/gm, '').trim()
  return /^- |\n- /.test(body) ? body : ''
}

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (!m) return { data: {}, body: text }
  const data = {}
  for (const line of m[1].split('\n')) {
    const kv = /^(\w+):\s*(.*)$/.exec(line)
    if (kv) data[kv[1]] = kv[2].replace(/^(['"])(.*)\1$/, '$2')
  }
  return { data, body: text.slice(m[0].length) }
}

const all = await packages()
const released = await releasedPackages(version, all)
const previous = await previousVersion(version)

let title
let body
if (handWritten) {
  const parsed = frontmatter(await readFile(file, 'utf8'))
  title = parsed.data.title
  body = parsed.body.trim()
} else {
  const sections = []
  for (const p of all) {
    const log = join(repo, 'packages', p.dir, 'CHANGELOG.md')
    if (!existsSync(log)) continue
    const section = changelogSection(await readFile(log, 'utf8'), version)
    if (section) sections.push(`### \`${p.name}\`\n\n${section.replace(/^### /gm, '#### ')}`)
  }
  body = sections.length ? `## Changes\n\n${sections.join('\n\n')}` : 'Maintenance release.'
}

const footer = ['---']
if (released.length) {
  const links = released.map(name => `[\`${name}\`](https://www.npmjs.com/package/${name}/v/${version})`)
  footer.push(`**Packages** · ${links.join(' · ')}`)
}
if (previous) {
  const range = `contentmap@${previous}...contentmap@${version}`
  footer.push(`**Full changelog** · [\`${range}\`](https://github.com/${slug}/compare/${range})`)
}

if (flag === '--title') {
  process.stdout.write(title ? `contentmap ${version} — ${title}` : `contentmap ${version}`)
} else {
  process.stdout.write(`${body}\n\n${footer.join('\n\n')}\n`)
}

/**
 * The packages released at this version, from their tags — `<name>@<version>`.
 * Read from git rather than from package.json, so an old version reports what
 * it shipped, not what exists today.
 */
async function releasedPackages(v, known) {
  const { execFileSync } = await import('node:child_process')
  let names = []
  try {
    names = execFileSync('git', ['tag', '--list', `*@${v}`], { cwd: repo, encoding: 'utf8' })
      .split('\n')
      .map(t => t.trim().slice(0, -(v.length + 1)))
      .filter(Boolean)
  } catch {
    names = []
  }
  if (names.length === 0) names = known.filter(p => p.version === v).map(p => p.name)
  return names.sort((a, b) => (a === 'contentmap' ? -1 : b === 'contentmap' ? 1 : a.localeCompare(b)))
}

/** The highest released version below this one, from the tags git knows about. */
async function previousVersion(v) {
  const { execFileSync } = await import('node:child_process')
  let tags = []
  try {
    tags = execFileSync('git', ['tag', '--list', 'contentmap@*'], { cwd: repo, encoding: 'utf8' })
      .split('\n')
      .map(t => t.replace('contentmap@', '').trim())
      .filter(t => /^\d+\.\d+\.\d+$/.test(t))
  } catch {
    return undefined
  }
  const key = s => s.split('.').map(Number)
  const below = tags.filter(t => compare(key(t), key(v.replace(/-.*/, ''))) < 0)
  below.sort((a, b) => compare(key(a), key(b)))
  return below.at(-1)
}

function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}
