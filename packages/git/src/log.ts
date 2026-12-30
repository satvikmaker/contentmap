import { spawn } from 'node:child_process'
import { posix } from 'node:path'

/** A person, as git names them. `.mailmap` is applied. */
export interface Person {
  name: string
  email: string
}

export interface LogEntry {
  hash: string
  /** When it became part of this history. A rebase or squash moves this one. */
  date: Date
  /** When it was first written. */
  authored: Date
  subject: string
  /** The author first, then everyone named by a `Co-authored-by:` line. */
  authors: Person[]
  /** It has more than one parent. */
  merge: boolean
}

/** A file as one commit has it. `blob` is git's id for the content. */
export interface Version {
  path: string
  blob: string
}

/** What one commit did to one path. */
export interface Change {
  /** The commit's place in the log. The newest is 0. */
  at: number
  /** The content it left there. Empty when it left none. */
  blob: string
  /**
   * What that was made from, in each parent that had it. Empty for a new file,
   * and for the old name of one that moved.
   */
  from: Version[]
}

export interface Log {
  commits: LogEntry[]
  /** By path, newest first. */
  changes: Map<string, Change[]>
  /** The files of the newest commit, and their content. */
  files: Map<string, string>
  /** Commits where a file that looks new may be an old one that was moved. */
  unsure: Set<number>
}

/** Git could not be run, or refused. `message` is its own. */
export class GitError extends Error {
  override readonly name = 'GitError'
  readonly missing: boolean
  readonly status: number | null
  constructor(message: string, status: number | null, missing = false) {
    super(message)
    this.status = status
    this.missing = missing
  }
}

/**
 * Variables that point git at a repository. A build started from a git hook has
 * them, and they name the repository of the hook, relative to its directory.
 * Which one a document is in is known here, so none of them is wanted.
 */
const ELSEWHERE = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']

export async function run(cwd: string, args: readonly string[], input?: string): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' }
  for (const name of ELSEWHERE) delete env[name]
  return await new Promise((done, fail) => {
    const child = spawn('git', args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    // It may end without reading all of it, which its status then says.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    const out: Buffer[] = []
    let err = ''
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()))
    child.on('error', (error: NodeJS.ErrnoException) =>
      fail(new GitError(error.message, null, error.code === 'ENOENT'))
    )
    child.on('close', status => {
      if (status === 0) done(Buffer.concat(out).toString('utf8'))
      else fail(new GitError(err.trim() || `git ended with status ${status}`, status))
    })
  })
}

const FIELDS = [
  '%H',
  '%ct',
  '%at',
  '%aN',
  '%aE',
  '%s',
  '%(trailers:key=Co-authored-by,valueonly,separator=%x02)'
]

/**
 * How many files one commit may move and edit before git stops looking for
 * which became which. Its own limit is 1,000: past that every file of a large
 * move was new on the day of the move. This many take it six seconds, once.
 */
const RENAME_LIMIT = 5000

/**
 * Every commit that touched a file with one of these extensions, newest first.
 *
 * One walk for all of them: asking git about each file, as `git log --follow`
 * has to, walks the whole history once per document.
 *
 * With `exact`, only a file that moved unchanged is followed, which takes no
 * file contents to see.
 */
export async function readLog(
  root: string,
  head: string,
  extensions: readonly string[],
  exact: boolean
): Promise<Log> {
  const [output, tree] = await Promise.all([
    run(root, [
      // Somebody's own settings must not change the answer. `log.showRoot=false`
      // leaves out the files of the first commit, which is where most were made.
      '-c',
      'log.showRoot=true',
      '-c',
      'log.showSignature=false',
      '-c',
      'log.follow=false',
      'log',
      '--no-ext-diff',
      '--no-notes',
      '--encoding=UTF-8',
      // Parents after children even where a clock was wrong, so "newer" can be
      // read from the order.
      '--date-order',
      '-z',
      '--raw',
      '--no-abbrev',
      // What a merge made that none of its parents had. Without it a file that
      // came in with `git subtree add`, or while solving a conflict, was in no
      // commit at all.
      '-c',
      '--combined-all-paths',
      exact ? '-M100%' : '-M',
      `-l${RENAME_LIMIT}`,
      `--format=%x01${FIELDS.join('%x00')}%x03`,
      head,
      '--',
      ...extensions.map(matching)
    ]),
    run(root, ['ls-tree', '-r', '-z', '--full-tree', head])
  ])
  const log = parseLog(output, exact)
  for (const line of tree.split('\0')) {
    const [, blob, path] = /^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(line) ?? []
    if (path !== undefined && extensions.includes(extensionOf(path))) log.files.set(path, blob!)
  }
  await applyMailmap(root, log.commits)
  return log
}

export function extensionOf(path: string): string {
  return posix.extname(path).slice(1).toLowerCase()
}

/** Every file with an extension, wherever it is and however it is written. */
function matching(extension: string): string {
  const name = extension === '' ? '*' : `*.${extension.replace(/[^\p{L}\p{N}_-]/gu, '?')}`
  return `:(top,glob,icase)**/${name}`
}

/** A commit starts with a byte no status does, so a file name cannot look like one. */
const COMMIT = /^\n?\x01([0-9a-f]{40,64})$/
/** `:mode mode id id M`, with one more colon, mode, id and letter for each more parent. */
const CHANGE = /^\n?(:+)([0-9a-f ]+) ([A-Z]+)\d*$/

export function parseLog(output: string, exact = false): Log {
  const commits: LogEntry[] = []
  const changes = new Map<string, Change[]>()
  const unsure = new Set<number>()
  const note = (path: string, change: Change): void => {
    const list = changes.get(path)
    if (list) list.push(change)
    else changes.set(path, [change])
  }

  // How many files the commit made and deleted, that git saw no move in.
  let made = 0
  let deleted = 0
  const settle = (): void => {
    if (made * deleted > (exact ? 0 : RENAME_LIMIT ** 2)) unsure.add(commits.length - 1)
    made = deleted = 0
  }

  // Files a merge has under a name that not every parent knew.
  const strays: { path: string; change: Change }[] = []

  const tokens = output.split('\0')
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i++]!
    const hash = COMMIT.exec(token)?.[1]
    if (hash !== undefined) {
      settle()
      const [committed, authored, name, email, subject, others] = tokens.slice(i, i + 6)
      i += 6
      commits.push({
        hash,
        date: new Date(Number(committed) * 1000),
        authored: new Date(Number(authored) * 1000),
        subject: subject ?? '',
        authors: [{ name: name ?? '', email: email ?? '' }, ...coauthors(others ?? '')],
        merge: false
      })
      continue
    }
    const [, colons, numbers, letters] = CHANGE.exec(token) ?? []
    if (colons === undefined) continue
    const at = commits.length - 1
    const parents = colons.length
    // As many modes as ids, and the last of each is the commit's own.
    const ids = numbers!.split(' ').slice(parents + 1)
    const moved = letters === 'R'
    // A merge names the file in every parent, and then where it is now.
    const names = tokens.slice(i, i + (parents > 1 ? parents + 1 : moved ? 2 : 1))
    i += names.length
    const path = names.at(-1)!
    const from = ids
      .slice(0, parents)
      .map((blob, n) => ({ path: names[n]!, blob }))
      .filter(({ blob }) => !NONE.test(blob))
    const blob = NONE.test(ids[parents]!) ? '' : ids[parents]!
    const change = { at, blob, from }
    note(path, change)
    if (blob !== '' && from.length < parents && parents > 1) strays.push({ path, change })
    if (moved) note(names[0]!, { at, blob: '', from: [] })
    if (parents > 1) commits[at]!.merge = true
    else if (letters === 'A') made++
    else if (letters === 'D') deleted++
  }
  settle()
  findOrigins(strays, changes)
  return { commits, changes, files: new Map(), unsure }
}

/**
 * Where a merge that put a file in another place took it from.
 *
 * `git subtree add` puts the README of another repository in `docs/README.md`.
 * There is one in the root as well, so git sees no move, and the file would be
 * as old as that merge.
 */
function findOrigins(
  strays: readonly { path: string; change: Change }[],
  changes: ReadonlyMap<string, readonly Change[]>
): void {
  if (strays.length === 0) return
  const made = new Map(strays.map(({ change }) => [change.blob, [] as (Version & Change)[]]))
  for (const [path, list] of changes) {
    for (const change of list) made.get(change.blob)?.push({ ...change, path })
  }
  for (const { path, change } of strays) {
    if (change.from.some(({ blob }) => blob === change.blob)) continue
    const [origin] = made
      .get(change.blob)!
      .filter(from => from.at > change.at && from.path !== path)
      .sort((a, b) => a.at - b.at)
    if (origin) change.from.push({ path: origin.path, blob: origin.blob })
  }
}

/** The id of a file that is not there. */
const NONE = /^0+$/

function coauthors(trailers: string): Person[] {
  return trailers
    .replace(/\x03$/, '')
    .split('\x02')
    .flatMap(line => {
      const [, name, email] = /^\s*(.*?)\s*<([^<>]*)>\s*$/.exec(line) ?? []
      return name !== undefined && name !== '' && email !== undefined ? [{ name, email }] : []
    })
}

/**
 * Git maps the author of a commit itself, and leaves what a message says as it
 * is. So one person was two, once as author and once as co-author.
 */
async function applyMailmap(root: string, commits: readonly LogEntry[]): Promise<void> {
  const people = commits.flatMap(({ authors }) => authors.slice(1))
  const written = [...new Set(people.map(({ name, email }) => `${name} <${email}>`))]
  if (written.length === 0) return
  const output = await run(root, ['check-mailmap', '--stdin'], `${written.join('\n')}\n`)
  const mapped = new Map(output.split('\n').map((line, n) => [written[n], line]))
  for (const person of people) {
    const [, name, email] =
      /^(.*) <(.*)>$/.exec(mapped.get(`${person.name} <${person.email}>`) ?? '') ?? []
    if (name !== undefined && email !== undefined) Object.assign(person, { name, email })
  }
}

export interface Trace {
  /** The commits that made the file what it is, newest first: numbers into `log.commits`. */
  found: number[]
  /** Those of them where it, or a file it was made from, was new. */
  made: number[]
}

/**
 * The commits that made one file what it is, through renames and merges.
 *
 * Followed by content, from what the file holds now to what that was made
 * from. The name alone is not enough: an edit on a branch that a merge threw
 * away was taken for the last change, and so was one to a README of another
 * repository that was merged into a folder of this one.
 */
export function historyOf({ commits, changes, files }: Log, path: string): Trace {
  const found = new Set<number>()
  const made: number[] = []
  const seen = new Set<Change>()
  const next: (Version & { after: number })[] = []
  const now = files.get(path)
  if (now !== undefined) next.push({ path, blob: now, after: -1 })
  for (let version; (version = next.pop());) {
    const { path, blob, after } = version
    const all = changes.get(path) ?? []
    const change = all.find(({ at, blob: left }) => at > after && left === blob)
    if (change === undefined || seen.has(change)) continue
    seen.add(change)
    const { at, from } = change
    // A merge that took the file as one side had it did not change it, though
    // git lists it when the other side knew it by another name.
    const taken = commits[at]!.merge && from.some(parent => parent.blob === blob)
    if (!taken) found.add(at)
    if (from.length > 0) {
      next.push(...from.map(parent => ({ ...parent, after: at })))
      continue
    }
    // Deleted and put back, it is the same file. A new one under the name of
    // one that moved away is not.
    const before = all.find(other => other.at > at)
    if (before?.blob === '' && before.from.length > 0) {
      next.push(...before.from.map(parent => ({ ...parent, after: before.at })))
    } else made.push(at)
  }
  return { found: [...found].sort((a, b) => a - b), made }
}
