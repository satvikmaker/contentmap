import { posix } from 'node:path'
import picomatch from 'picomatch'

/**
 * Whether a build collects a file, by its path relative to the collection.
 *
 * Core finds files with tinyglobby, which rewrites a pattern before it hands
 * it to picomatch. Without the same rewriting the two disagree: `drafts` as an
 * exclusion means everything in that folder to the build and one file to
 * picomatch, so an editor completed fields in files the build never reads.
 */
export function matcher(
  include: readonly string[],
  exclude: readonly string[]
): (path: string) => boolean {
  const wanted: string[] = []
  const unwanted: string[] = []
  for (const pattern of include) {
    if (isNegated(pattern)) unwanted.push(rewrite(pattern.slice(1)))
    else if (pattern !== '') wanted.push(rewrite(pattern))
  }
  for (const pattern of exclude) {
    if (pattern !== '' && !isNegated(pattern)) unwanted.push(rewrite(pattern))
  }
  if (wanted.length === 0) return () => false
  const included = picomatch(wanted, { dot: false })
  const excluded = unwanted.length > 0 ? picomatch(unwanted, { dot: false }) : () => false
  return path => included(path) && !excluded(path)
}

/** `!drafts/**`, but not the group `!(a|b).md`. */
function isNegated(pattern: string): boolean {
  return pattern[0] === '!' && pattern[1] !== '('
}

/** A folder stands for everything in it, and `./a` for `a`. */
function rewrite(pattern: string): string {
  const path = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern
  return posix.normalize(path.endsWith('*') ? path : `${path}/**`)
}
