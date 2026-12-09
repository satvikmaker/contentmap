import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * Retry a filesystem operation through descriptor exhaustion.
 *
 * Bounded concurrency prevents the pathological case, but a constrained
 * container can still hit EMFILE/ENFILE because stdio, the module loader and
 * the watcher all hold descriptors. These errors are transient by construction
 * — peers release descriptors as they finish — so a short backoff turns a hard
 * failure into a slightly slower success. Every other error rethrows at once.
 *
 * This wraps writes and directory reads as well as source reads: an fd-starved
 * build that crashed while *emitting* would be just as broken as one that
 * crashed while reading.
 */
/** Descriptor exhaustion. Transient on every platform. */
const TRANSIENT = new Set(['EMFILE', 'ENFILE'])

/**
 * Sharing violations, which only Windows produces.
 *
 * Windows refuses to rename or replace a file while another handle holds it,
 * and in watch mode there is always another handle: the watcher itself, plus
 * whatever the machine indexes with. The rename in an atomic write is the
 * exposed step, and it surfaces as EPERM or EBUSY rather than as anything
 * descriptor-shaped. It took out a CI rebuild that started and never finished.
 *
 * Deliberately NOT retried on POSIX, where these codes mean the permission is
 * genuinely denied and will stay denied. Retrying there would spend the full
 * backoff before reporting a read failure — the diagnostic this project treats
 * as a headline feature — and turn an instant, correct error into a slow one.
 */
const SHARING_VIOLATION = new Set(['EPERM', 'EBUSY', 'EACCES'])
const isWindows = process.platform === 'win32'

export async function withFdRetry<T>(operation: () => Promise<T>, attempts = 8): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (error) {
      const code: unknown = (error as { code?: unknown }).code
      const retryable =
        typeof code === 'string' &&
        (TRANSIENT.has(code) || (isWindows && SHARING_VIOLATION.has(code)))
      if (!retryable || attempt >= attempts) throw error
      await new Promise(resolve => setTimeout(resolve, 2 ** attempt))
    }
  }
}

let tmpCounter = 0

/**
 * Write a file through a temporary sibling and a rename.
 *
 * Caches were written in place, so a build killed mid-write left half a JSON
 * file for the next one to read. A rename replaces the file whole. The counter
 * keeps two writes racing for one path from sharing a temporary name.
 */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${tmpCounter++}.tmp`
  await withFdRetry(() => writeFile(tmp, content, 'utf8'))
  await withFdRetry(() => rename(tmp, path))
}

/**
 * Read and parse a JSON cache file, or undefined when there is none.
 *
 * A missing file is a cold cache and says nothing. One that cannot be read or
 * parsed is reported through `warn` before being treated the same way:
 * silently starting over hid every corrupt cache, and the cost it brings.
 */
export async function readCacheFile(
  path: string,
  warn?: (message: string) => void
): Promise<unknown> {
  let text: string
  try {
    text = await withFdRetry(() => readFile(path, 'utf8'))
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      warn?.(`Ignoring unreadable cache file ${path}: ${(error as Error).message}`)
    }
    return undefined
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    warn?.(`Ignoring corrupt cache file ${path}: ${(error as Error).message}. It will be rebuilt.`)
    return undefined
  }
}
