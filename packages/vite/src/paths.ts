/**
 * A test for "is this file inside that directory" that survives Windows.
 *
 * Vite reports files with forward slashes; the output directory comes from
 * `path.resolve` and uses backslashes there, so comparing the two as they
 * arrive never matches. Case is folded on Windows only, where the filesystem
 * ignores it and a drive letter can arrive either way round.
 *
 * Internal, and kept out of index.ts so the platform can be passed in: the
 * Windows half is the half most worth testing, and most of the machines that
 * run the tests are not Windows.
 */
export function within(
  dir: string,
  platform: NodeJS.Platform = process.platform
): (file: string) => boolean {
  const fold = (path: string): string => {
    const slashed = path.replace(/\\/g, '/')
    return platform === 'win32' ? slashed.toLowerCase() : slashed
  }
  const root = fold(dir).replace(/\/+$/, '')
  return file => {
    const candidate = fold(file)
    return candidate === root || candidate.startsWith(`${root}/`)
  }
}

/** A directory's path the way Vite spells module ids: forward slashes. */
export function slashed(path: string): string {
  return path.replace(/\\/g, '/')
}
