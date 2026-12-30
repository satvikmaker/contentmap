import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Nobody's own git settings, and nothing read from a hook that runs the tests. */
export const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'protocol.file.allow',
  GIT_CONFIG_VALUE_0: 'always',
  GIT_CONFIG_KEY_1: 'core.autocrlf',
  GIT_CONFIG_VALUE_1: 'false'
}
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete GIT_ENV[name]

export const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd: dir, env: GIT_ENV, encoding: 'utf8', stdio: 'pipe' }).trim()

export interface Step {
  /** Day of 2026 it was committed. */
  day: number
  /** Day it was written, when that was another. */
  authored?: number
  by?: string
  message?: string
  /** Default `main`. A new one starts from where `main` is. */
  branch?: string
  /** Start `branch` from nothing, as the history of another repository does. */
  orphan?: boolean
  merge?: string
  write?: Record<string, string>
  move?: [from: string, to: string][]
  remove?: string[]
}

export const day = (n: number): Date => new Date(Date.UTC(2026, 0, n))

const quoted = (path: string): string =>
  `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`
const data = (text: string): string => `data ${Buffer.byteLength(text)}\n${text}\n`

/** Make a repository with this history, in one go. */
export function repository(dir: string, steps: readonly Step[]): void {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  commit(dir, steps)
}

export function commit(dir: string, steps: readonly Step[]): void {
  // The last commit of each branch, by the number it has in the stream.
  const tips = new Map<string, string>()
  for (const branch of git(dir, 'branch', '--format=%(refname:short)').split('\n')) {
    if (branch !== '') tips.set(branch, git(dir, 'rev-parse', branch))
  }
  let stream = ''
  for (const [i, step] of steps.entries()) {
    const branch = step.branch ?? 'main'
    const by = step.by ?? 'Ada <ada@example.com>'
    const at = (n: number): string => `${day(n).getTime() / 1000} +0000`
    stream += `commit refs/heads/${branch}\nmark :${i + 1}\n`
    stream += `author ${by} ${at(step.authored ?? step.day)}\n`
    stream += `committer ${by} ${at(step.day)}\n`
    stream += data(step.message ?? `day ${step.day}`)
    const parent = tips.get(branch) ?? (step.orphan ? undefined : tips.get('main'))
    if (parent !== undefined) stream += `from ${parent}\n`
    tips.set(branch, `:${i + 1}`)
    if (step.merge) stream += `merge ${tips.get(step.merge)}\n`
    for (const [from, to] of step.move ?? []) stream += `R ${quoted(from)} ${quoted(to)}\n`
    for (const path of step.remove ?? []) stream += `D ${quoted(path)}\n`
    for (const [path, text] of Object.entries(step.write ?? {})) {
      stream += `M 100644 inline ${quoted(path)}\n${data(text)}`
    }
    stream += '\n'
  }
  execFileSync('git', ['fast-import', '--quiet', '--force'], {
    cwd: dir,
    env: GIT_ENV,
    input: stream,
    stdio: 'pipe'
  })
  git(dir, 'reset', '-q', '--hard', 'main')
}

/** Text that git still recognises after a line of it changed. */
export const page = (name: string, edit = ''): string =>
  Array.from({ length: 12 }, (_, i) => `${name} line ${i}\n`).join('') + edit

export function write(dir: string, path: string, text: string): string {
  const file = join(dir, path)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
  return file
}
