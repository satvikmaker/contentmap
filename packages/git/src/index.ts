import { GitError, type LogEntry } from './log.ts'
import { locate, type FileHistory } from './repository.ts'

/** The part of a transform's `ctx` that is used. */
export interface GitContext {
  /** Undefined for a document that did not come from a file. It has no history. */
  readonly sourcePath: string | undefined
  readonly logger: { warn(message: string): void }
}

export interface GitAuthor {
  /** As git has it, with `.mailmap` applied. */
  name: string
  /** Only with `emails: true`. */
  email?: string
}

export interface GitCommit {
  hash: string
  /** When it became part of this history: the date `git log` sorts by. */
  date: Date
  /** When it was first written, which a rebase or squash does not change. */
  authored: Date
  /** The first line of the message. */
  subject: string
  /** The author first, then everyone named by a `Co-authored-by:` line. */
  authors: GitAuthor[]
}

export interface GitInfo {
  /** The first commit of the file, through renames. */
  created: Date | undefined
  /** The last commit that changed the file. */
  updated: Date | undefined
  /** Everyone who changed it, those with the most commits first. */
  authors: (GitAuthor & { commits: number })[]
}

export interface GitOptions {
  /**
   * Commits that say nothing about the content, such as reformatting every
   * file: `commit => commit.subject.startsWith('style:')`. They count for
   * neither `updated` nor `authors`. The authors' emails are always there.
   */
  ignore?: ((commit: GitCommit) => boolean) | undefined
  /**
   * What to do about a document whose history is not here: in a shallow clone,
   * outside a repository, or without git. Its unknown dates are `undefined`
   * under each of these. Default `warn`, once.
   */
  onIncomplete?: 'fail' | 'warn' | 'ignore' | undefined
  /** Include email addresses, which then are in your site's data. Default false. */
  emails?: boolean | undefined
}

/**
 * When a document was created and last updated, and by whom.
 *
 * ```ts
 * transform: async (doc, ctx) => ({ ...doc, ...(await gitInfo(ctx)) })
 * ```
 *
 * A file that is not committed yet has no dates and no authors.
 */
export async function gitInfo(ctx: GitContext, options: GitOptions = {}): Promise<GitInfo> {
  const { commits, sure, hidden } = await read(ctx, options)
  const counted = commits.filter(commit => !options.ignore?.(present(commit, true)))
  const first = hidden === undefined ? commits.at(-1) : undefined
  // The newest that counts, unless a commit that is not here may be newer.
  const last = commits.slice(0, sure).find(commit => counted.includes(commit))
  return {
    created: first?.date,
    // Only reformatted since it was created: then that is when it changed.
    updated: (last ?? first)?.date,
    authors: authorsOf(counted.length > 0 || !first ? counted : [first], options)
  }
}

/**
 * Every commit that changed a document, newest first, through renames.
 *
 * Whatever you return from a transform is in your site's data, so pick the
 * fields a page shows: a commit message is not always meant for readers.
 */
export async function gitHistory(ctx: GitContext, options: GitOptions = {}): Promise<GitCommit[]> {
  const { commits } = await read(ctx, options)
  return commits
    .filter(commit => !options.ignore?.(present(commit, true)))
    .map(commit => present(commit, options.emails === true))
}

/** Why a history is not all here, and what to do about it. */
const HIDDEN: Record<NonNullable<FileHistory['hidden']>, readonly [why: string, hint: string]> = {
  shallow: [
    'this is a shallow clone, without the older commits',
    'Fetch them before the build: `fetch-depth: 0` for actions/checkout, `VERCEL_DEEP_CLONE=true` in the environment on Vercel, `git fetch --unshallow` elsewhere.'
  ],
  partial: [
    'this is a partial clone, where a file that was renamed and edited in one commit looks new',
    'Clone without a `filter` to have its first date.'
  ],
  large: [
    'one commit moved more files than git can tell from new ones',
    'Move files in one commit and edit them in the next, and each keeps its history.'
  ]
}

async function read(ctx: GitContext, { onIncomplete = 'warn' }: GitOptions): Promise<FileHistory> {
  const nothing: FileHistory = { commits: [], sure: 0, hidden: undefined }
  if (ctx.sourcePath === undefined) return nothing
  const { file, repository } = await locate(ctx.sourcePath)

  let known = nothing
  let problem: IncompleteHistoryError | undefined
  if (repository === undefined) {
    problem = new IncompleteHistoryError(
      'the content is not in a git repository',
      "In a container, copy `.git` into the build too: `.dockerignore` often leaves it out. A site that is not in git at all wants `onIncomplete: 'ignore'`."
    )
  } else {
    try {
      known = await repository.history(file)
      if (known.hidden) problem = new IncompleteHistoryError(...HIDDEN[known.hidden])
    } catch (error) {
      if (!(error instanceof GitError)) throw error
      problem = error.missing
        ? new IncompleteHistoryError(
            'git is not installed here',
            'Install it where the site is built. The slim images of Node do not have it.'
          )
        : new IncompleteHistoryError(`git refused: ${error.message.split('\n')[0]}`, undefined)
    }
  }
  if (problem && onIncomplete === 'fail') throw problem
  if (problem && onIncomplete === 'warn') warnOnce(ctx, problem)
  return known
}

/** A document's dates and authors cannot be known here. */
export class IncompleteHistoryError extends Error {
  override readonly name = 'IncompleteHistoryError'
  readonly hint: string | undefined
  constructor(why: string, hint: string | undefined) {
    super(`git cannot tell when this document was written: ${why}`)
    this.hint = hint
  }
}

const warned = new WeakMap<object, Set<string>>()

/** Once for each logger, which is once for each build. Not for every document. */
function warnOnce({ logger }: GitContext, { message, hint }: IncompleteHistoryError): void {
  const said = warned.get(logger) ?? new Set()
  warned.set(logger, said)
  if (said.has(message)) return
  said.add(message)
  logger.warn(
    `${message.replace('this document was', 'some documents were')}. What is unknown is left \`undefined\`.${hint ? ` ${hint}` : ''}`
  )
}

function present({ merge: _, authors, ...commit }: LogEntry, emails: boolean): GitCommit {
  return {
    ...commit,
    authors: authors.map(({ name, email }) => (emails ? { name, email } : { name }))
  }
}

/** One entry a person, under the name they used last. */
function authorsOf(commits: readonly LogEntry[], { emails }: GitOptions): GitInfo['authors'] {
  const people: { name: string; email: string; commits: number }[] = []
  // The same person by address, or by name from another machine.
  const byEmail = new Map<string, number>()
  const byName = new Map<string, number>()
  // Merging what two others wrote is no writing, unless nothing else is known.
  const written = commits.filter(({ merge }) => !merge)
  for (const { authors } of written.length > 0 ? written : commits) {
    const counted = new Set<number>()
    for (const { name, email } of authors) {
      const address = email.toLowerCase()
      let who = (address === '' ? undefined : byEmail.get(address)) ?? byName.get(name)
      if (who === undefined) {
        who = people.length
        people.push({ name, email, commits: 0 })
      }
      if (address !== '') byEmail.set(address, who)
      byName.set(name, who)
      counted.add(who)
    }
    for (const who of counted) people[who]!.commits++
  }
  return people
    .sort((a, b) => b.commits - a.commits)
    .map(({ name, email, commits }) =>
      emails === true ? { name, email, commits } : { name, commits }
    )
}
