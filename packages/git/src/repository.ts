import { existsSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { extensionOf, historyOf, readLog, run, type Log, type LogEntry } from './log.ts'

export interface FileHistory {
  /** Newest first. */
  commits: LogEntry[]
  /**
   * How many of those are newer than anything hidden. After them there may be
   * a commit nobody can see here.
   */
  sure: number
  /** Why the first commit of the file is not known. Undefined when it is. */
  hidden: 'shallow' | 'partial' | 'large' | undefined
}

interface State {
  head: string | undefined
  /** Commits whose parents are missing. Empty in a full clone. */
  shallow: ReadonlySet<string>
  /** File contents are fetched from the server when asked for. */
  partial: boolean
  /** Names that differ in case only are one file here, as on macOS and Windows. */
  ignoreCase: boolean
  logs: Map<string, Promise<Log>>
}

/** Formats one document may be converted between, so that renames are followed. */
const FAMILIES = [
  ['md', 'mdx', 'markdown'],
  ['yaml', 'yml', 'json', 'jsonc', 'json5', 'toml']
]
/** Often enough for a dev server to notice a commit, and rare in a build. */
const CHECK_HEAD_MS = 2000

/** A git working tree, and what has been read of its history. */
export class Repository {
  readonly root: string
  #state: Promise<State> | undefined
  #checkedAt = 0

  constructor(root: string) {
    this.root = root
  }

  async history(file: string): Promise<FileHistory> {
    const state = await this.#current()
    // Nothing committed yet, which hides nothing.
    if (state.head === undefined) return { commits: [], sure: 0, hidden: undefined }

    const path = relative(this.root, file).split(sep).join('/')
    const extension = extensionOf(path)
    const family = FAMILIES.find(list => list.includes(extension)) ?? [extension]
    const key = family.join()
    let reading = state.logs.get(key)
    if (reading === undefined) {
      reading = readLog(this.root, state.head, family, state.partial)
      state.logs.set(key, reading)
      // Not kept when it failed: a dev server that was once out of processes
      // had no dates until the next commit.
      reading.catch(() => state.logs.delete(key))
    }
    const log = await reading

    const { found, made } = historyOf(log, committedName(log, path, state.ignoreCase))
    const all = found.map(at => log.commits[at]!)
    // Git shows the oldest commits of a shallow clone as if they had created
    // every file. Whether they touched this one at all, nobody can tell.
    const edge = all.findIndex(commit => state.shallow.has(commit.hash))
    if (edge !== -1) {
      const commits = all.filter(commit => !state.shallow.has(commit.hash))
      return { commits, sure: edge, hidden: 'shallow' }
    }
    const moved = made.some(at => log.unsure.has(at))
    const hidden = moved ? (state.partial ? 'partial' : 'large') : undefined
    return { commits: all, sure: all.length, hidden }
  }

  async #current(): Promise<State> {
    if (this.#state === undefined || Date.now() - this.#checkedAt > CHECK_HEAD_MS) {
      this.#checkedAt = Date.now()
      this.#state = this.#read(this.#state)
    }
    return await this.#state
  }

  /** The state now, keeping what was read before when no commit was made. */
  async #read(before: Promise<State> | undefined): Promise<State> {
    const [head, about, config = ''] = await Promise.all([
      optional(run(this.root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])),
      run(this.root, ['rev-parse', '--is-shallow-repository', '--git-path', 'shallow']),
      optional(
        run(this.root, [
          'config',
          '--get-regexp',
          '^(extensions\\.partialclone|remote\\..*\\.promisor|core\\.ignorecase)$'
        ])
      )
    ])
    const [isShallow, file] = about.split(/\r?\n/)
    const shallow =
      isShallow === 'true'
        ? (await readFile(resolve(this.root, file!), 'utf8')).split(/\s+/).filter(Boolean)
        : []
    const last = await before?.catch(() => undefined)
    if (last && last.head === head && last.shallow.size === shallow.length) return last
    return {
      head,
      shallow: new Set(shallow),
      partial: /^(?:extensions|remote)\./m.test(config),
      ignoreCase: /^core\.ignorecase true$/m.test(config),
      logs: new Map()
    }
  }
}

/** The output, or undefined when git says there is none by ending with 1. */
async function optional(output: Promise<string>): Promise<string | undefined> {
  try {
    return (await output).trim()
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return undefined
    throw error
  }
}

/** The name git has for a file on disk. */
function committedName({ files }: Log, path: string, ignoreCase: boolean): string {
  if (files.has(path)) return path
  // macOS may hand back a name in another Unicode form than git stores.
  const composed = path.normalize('NFC')
  if (files.has(composed) || !ignoreCase) return composed
  // Renamed from `Post.md` to `post.md` in the Finder, which git does not
  // notice there: nothing is left to commit, and the page had no dates.
  const folded = composed.toLowerCase()
  for (const name of files.keys()) if (name.toLowerCase() === folded) return name
  return composed
}

const repositories = new Map<string, Repository>()

/** The repository a file is in, and the file's real path. */
export async function locate(
  source: string
): Promise<{ file: string; repository: Repository | undefined }> {
  // Through a symbolic link, git knows the file by where it really is.
  const file = await realpath(source).catch(() => source)
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const known = repositories.get(dir)
    if (known) return { file, repository: known }
    // A directory in a clone, a file in a submodule or a linked worktree.
    if (existsSync(join(dir, '.git'))) {
      const repository = new Repository(dir)
      repositories.set(dir, repository)
      return { file, repository }
    }
    if (dirname(dir) === dir) return { file, repository: undefined }
  }
}
