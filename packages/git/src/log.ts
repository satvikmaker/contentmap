import { spawn } from 'node:child_process'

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
}

/** What one commit did to one path. */
export interface Change {
  /** The commit's place in the log. The newest is 0. */
  at: number
  kind: 'added' | 'edited' | 'gone' | 'renamed'
  /** Where a renamed file was before. */
  from?: string
}

export interface Log {
  commits: LogEntry[]
  changes: Map<string, Change[]>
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

export async function run(cwd: string, args: readonly string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' }
  for (const name of ELSEWHERE) delete env[name]
  return await new Promise((done, fail) => {
    const child = spawn('git', args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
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
 * Every commit that touched a file matching `pathspec`, newest first.
 *
 * One walk for all of them: asking git about each file, as `git log --follow`
 * has to, walks the whole history once per document.
 */
export async function readLog(
  root: string,
  pathspec: readonly string[],
  exactRenames: boolean
): Promise<Log> {
  const output = await run(root, [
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
    '--name-status',
    exactRenames ? '-M100%' : '-M',
    `--format=%x01${FIELDS.join('%x00')}%x03`,
    'HEAD',
    '--',
    ...pathspec
  ])
  return parseLog(output)
}

/** A commit starts with a byte no status does, so a file name cannot look like one. */
const COMMIT = /^\n?\x01([0-9a-f]{40,64})$/
const STATUS = /^\n?([A-Z])\d*$/

export function parseLog(output: string): Log {
  const commits: LogEntry[] = []
  const changes = new Map<string, Change[]>()
  const note = (path: string, change: Change): void => {
    const list = changes.get(path)
    if (list) list.push(change)
    else changes.set(path, [change])
  }

  const tokens = output.split('\0')
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i++]!
    const hash = COMMIT.exec(token)?.[1]
    if (hash !== undefined) {
      const [committed, authored, name, email, subject, others] = tokens.slice(i, i + 6)
      i += 6
      commits.push({
        hash,
        date: new Date(Number(committed) * 1000),
        authored: new Date(Number(authored) * 1000),
        subject: subject ?? '',
        authors: [{ name: name ?? '', email: email ?? '' }, ...coauthors(others ?? '')]
      })
      continue
    }
    const status = STATUS.exec(token)?.[1]
    if (status === undefined) continue
    const at = commits.length - 1
    const path = tokens[i++]!
    if (status === 'R' || status === 'C') {
      const to = tokens[i++]!
      if (status === 'R') note(path, { at, kind: 'gone' })
      note(to, { at, kind: 'renamed', from: path })
    } else {
      note(path, { at, kind: status === 'A' ? 'added' : status === 'D' ? 'gone' : 'edited' })
    }
  }
  return { commits, changes }
}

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
 * The commits that made one file what it is, newest first, through renames.
 *
 * Numbers into `log.commits`.
 */
export function historyOf({ changes }: Log, path: string): number[] {
  const found: number[] = []
  let current = path
  let after = -1
  for (;;) {
    let moved: Change | undefined
    for (const change of changes.get(current) ?? []) {
      if (change.at <= after || change.kind === 'gone') continue
      found.push(change.at)
      if (change.kind === 'renamed') {
        moved = change
        break
      }
    }
    if (moved?.from === undefined) break
    // Somebody may have edited the file under its old name on another branch,
    // merged after the rename. Those edits are this file's too, unless a new
    // file has taken the name since.
    const at = moved.at
    const since = (changes.get(moved.from) ?? []).filter(change => change.at <= at)
    if (since.every(change => change.kind === 'edited' || change.kind === 'gone')) {
      for (const change of since) if (change.kind === 'edited') found.push(change.at)
    }
    current = moved.from
    after = at
  }
  return [...new Set(found)].sort((a, b) => a - b)
}
