/**
 * Benchmark runs, newest first. Every run is a file in content/benchmarks/ and
 * none is ever edited or removed, so the list is the project's whole history.
 */
import { benchmarks } from 'contentmap/generated'

export type Run = ReturnType<typeof benchmarks.all>[number]
export type ToolResult = Run['tools'][number]

const newestFirst = (a: Run, b: Run): number =>
  b.date.localeCompare(a.date) || (b.startedAt ?? '').localeCompare(a.startedAt ?? '')

/** Every run, newest first. A copy: sorting it never touches the index. */
export const runs: Run[] = [...benchmarks.all()].sort(newestFirst)

/** Runs produced by a benchmark script, as opposed to figures recovered from the README. */
export const measuredRuns: Run[] = runs.filter(r => r.source === 'run')

/** The run the site quotes: the newest one a script produced. */
export const latest: Run = (() => {
  const run = measuredRuns[0]
  if (!run) throw new Error('No benchmark run in content/benchmarks/')
  return run
})()

/** A run's file name without the extension, which is also its anchor on the history table. */
export const runId = (run: Run): string => run._meta.id

export const toolIn = (run: Run, id: string): ToolResult | undefined => run.tools.find(t => t.id === id)

/** What a page listing ten documents ships with this tool, when the run measured it. */
export function bundleOf(run: Run, id: string): { kb: number; gzipKb?: number; date: string } | undefined {
  const t = toolIn(run, id)
  if (t?.bundleKb !== undefined) return { kb: t.bundleKb, gzipKb: t.bundleGzipKb, date: run.date }
  const b = run.bundle
  if (!b) return undefined
  if (id === 'contentmap') return { kb: b.contentmapKb, gzipKb: b.contentmapGzipKb, date: run.date }
  if (id === 'content-collections' && b.contentCollectionsKb > 0)
    return { kb: b.contentCollectionsKb, date: b.contentCollectionsDate }
  return undefined
}

/** The machine a run used: its label when it has one, else its CPU and OS. */
export function whereRan(run: Run): string {
  const env = run.environment
  if (env?.host) return env.host
  if (run.machine.cpu === 'not recorded') return 'Machine not recorded'
  return `${run.machine.cpu}, ${run.machine.os}`
}

/** The GitHub URL of a run's raw JSON. */
export const sourceUrl = (run: Run): string =>
  `https://github.com/satvikmaker/contentmap/blob/main/website/content/benchmarks/${runId(run)}.json`
