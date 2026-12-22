import { isAbsolute, relative, sep, type PlatformPath } from 'node:path'

/** POSIX-normalised path. Windows separators are a portability trap. */
export function toPosix(p: string): string {
  return sep === '\\' ? p.replaceAll('\\', '/') : p
}

export function relPosix(from: string, to: string): string {
  return toPosix(relative(from, to))
}

/**
 * Document id from a path relative to the collection directory: extension
 * stripped, trailing `/index` removed. `posts/hello.md` -> `posts/hello`,
 * `posts/intro/index.md` -> `posts/intro`.
 */
export function idFromPath(relativePath: string): string {
  let id = toPosix(relativePath).replace(/\.[^./]+$/, '')
  if (id.endsWith('/index')) id = id.slice(0, -'/index'.length)
  else if (id === 'index') id = ''
  return id
}

/**
 * `child` is `parent` itself or somewhere below it.
 *
 * `isAbsolute`, not a leading separator: on Windows a path on another drive
 * comes back from `relative` as `D:\\x`, which starts with neither. `path` is
 * for tests, which check the Windows rules on any machine.
 */
export function isWithin(
  parent: string,
  child: string,
  path: Pick<PlatformPath, 'relative' | 'isAbsolute' | 'sep'> = { relative, isAbsolute, sep }
): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!leavesBy(rel, path.sep) && !path.isAbsolute(rel))
}

/**
 * A relative path whose first segment is `..`, so it climbs out.
 *
 * The segment, not the prefix: `..drafts/a.md` is a folder named `..drafts`
 * below the parent, and testing `startsWith('..')` put it outside.
 */
function leavesBy(rel: string, separator: string): boolean {
  return rel === '..' || rel.startsWith(`..${separator}`)
}

/** Levenshtein distance, capped — powers did-you-mean hints. */
function distance(a: string, b: string, max = 3): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const v = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost)
      row.push(v)
      if (v < best) best = v
    }
    if (best > max) return max + 1
    prev = row
  }
  return prev[b.length]!
}

/** Nearest candidate within edit distance 2, or undefined. */
export function suggest(input: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined
  let bestScore = 3
  for (const c of candidates) {
    const d = distance(input, c, bestScore)
    if (d < bestScore) {
      bestScore = d
      best = c
    }
  }
  return best
}

/** Valid JS identifier — collection names become export names. */
export function isIdentifier(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
}

/**
 * The name of a collection's cache file, without its extension.
 *
 * A collection name is an identifier, so `$` is the only character in it that
 * is awkward in a filename. Replaced by `_`, it gave `$posts` and `_posts` one
 * file, and each build of one threw away what the other had cached.
 */
export function cacheFileName(collection: string): string {
  return collection.replaceAll('$', '%24')
}
