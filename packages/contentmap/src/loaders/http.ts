import { stableStringify } from '../utils/digest.ts'
import {
  defineLoader,
  type LoadedRecord,
  type Loader,
  type LoaderContext,
  type LoadResult
} from './types.ts'

export type Revalidate = 'etag' | 'always' | { seconds: number }
export type RemoteErrorPolicy = 'cache' | 'fail' | 'empty'

export interface HttpLoaderOptions<T = unknown> {
  url: string | (() => string | Promise<string>)
  /**
   * Request headers.
   *
   * A FUNCTION, deliberately. It is evaluated per request and never
   * serialized, which is what keeps an Authorization value out of the cache
   * file that sits in the project directory.
   */
  headers?: () => Record<string, string> | Promise<Record<string, string>>
  /** Pull the record array out of the payload. Defaults to the payload itself. */
  select?: (payload: unknown) => readonly T[]
  /** Stable identity per record. Required: there is no file path to fall back on. */
  id: (record: T, index: number) => string
  /** Body text, for records carrying prose. */
  body?: (record: T) => string | undefined
  /** Shape the record. Defaults to the record as received. */
  data?: (record: T) => Record<string, unknown>
  /** Default `etag`. */
  revalidate?: Revalidate
  /** Behaviour when the request fails. Default `cache`. */
  onError?: RemoteErrorPolicy
  /** Injection point for tests and for custom transports. */
  fetch?: typeof globalThis.fetch
}

export class RemoteFetchError extends Error {
  override readonly name = 'RemoteFetchError'
  readonly hint: string
  constructor(message: string, hint: string) {
    super(message)
    this.hint = hint
  }
}

/**
 * Load records from an HTTP endpoint.
 *
 * Revalidation is keyed on the RESPONSE DIGEST rather than the etag: a server
 * that rotates etags without changing content would otherwise invalidate every
 * downstream document on every build.
 */
export function http<T = unknown>(options: HttpLoaderOptions<T>): Loader {
  const revalidate = options.revalidate ?? 'etag'
  const onError = options.onError ?? 'cache'

  return defineLoader({
    name: 'http',
    async load(ctx: LoaderContext): Promise<LoadResult> {
      const snapshot = ctx.snapshot()

      if (ctx.frozen) {
        // --frozen is the lockfile equivalent for content: never reach the
        // network, and fail rather than silently produce a different build.
        if (snapshot) return { records: snapshot, fromCache: true }
        throw new RemoteFetchError(
          `Collection "${ctx.collection}" has no cached data and --frozen forbids fetching`,
          'Run once without --frozen to populate the cache, and commit it if you need reproducible builds.'
        )
      }

      // The snapshot holds records AFTER `select`, `id`, `data` and `body`
      // ran. Under a different config those mappers may have changed, so the
      // records are stale even though the payload is not: no shortcut below
      // may answer with them, and no conditional request may invite a 304
      // that leaves nothing to re-map. A failed request still falls back to
      // the snapshot, which beats no content at all.
      const cached = ctx.meta.get('configDigest') === ctx.config.configDigest ? snapshot : undefined

      if (typeof revalidate === 'object' && cached && !ctx.forced) {
        const fetchedAt = Number(ctx.meta.get('fetchedAt') ?? 0)
        const age = (Date.now() - fetchedAt) / 1000
        if (Number.isFinite(age) && age < revalidate.seconds) {
          ctx.logger.debug(`${ctx.collection}: within revalidate window, using cache`)
          return { records: cached, fromCache: true }
        }
      }

      const doFetch = options.fetch ?? globalThis.fetch
      const url = typeof options.url === 'function' ? await options.url() : options.url
      const headers: Record<string, string> = { ...(await options.headers?.()) }
      // The build knows these are secret, so a record or cache entry that
      // repeats one is a leak, not a lookalike.
      for (const value of credentialsOf(url, headers)) ctx.secret?.(value)

      if (revalidate === 'etag' && cached) {
        const etag = ctx.meta.get('etag')
        const lastModified = ctx.meta.get('lastModified')
        if (etag) headers['If-None-Match'] = etag
        if (lastModified) headers['If-Modified-Since'] = lastModified
      }

      let response: Response
      try {
        response = await request(doFetch, url, headers, ctx.signal)
      } catch (error) {
        return handleFailure(ctx, snapshot, onError, reasonOf(error))
      }

      // 304 costs one round trip and no parsing at all.
      if (response.status === 304 && cached) {
        ctx.logger.debug(`${ctx.collection}: not modified`)
        ctx.meta.set('fetchedAt', String(Date.now()))
        return { records: cached, fromCache: true }
      }

      if (!response.ok) {
        return handleFailure(ctx, snapshot, onError, `${response.status} ${response.statusText}`)
      }

      let text: string
      try {
        text = await response.text()
      } catch (error) {
        // The headers arrived and the connection dropped during the body:
        // the same failed request as one that never connected.
        return handleFailure(ctx, snapshot, onError, reasonOf(error))
      }
      const digest = ctx.digest(text)

      // The digest, not the etag, decides whether anything changed.
      if (cached && digest === ctx.meta.get('digest')) {
        ctx.meta.set('fetchedAt', String(Date.now()))
        return { records: cached, fromCache: true }
      }

      let payload: unknown
      try {
        payload = JSON.parse(text)
      } catch (error) {
        return handleFailure(ctx, snapshot, onError, `invalid JSON: ${(error as Error).message}`)
      }

      const items = options.select ? options.select(payload) : (payload as readonly T[])
      if (!Array.isArray(items)) {
        return handleFailure(
          ctx,
          snapshot,
          onError,
          'expected an array of records; use `select` to point at one'
        )
      }

      const records: LoadedRecord[] = items.map((item, index) => {
        const id = options.id(item, index)
        const data = options.data ? options.data(item) : (item as Record<string, unknown>)
        const body = options.body?.(item)
        return {
          id,
          data,
          ...(body === undefined ? {} : { body }),
          // Not JSON.stringify, to which every Set and Map is `{}`: an edit
          // inside one went unnoticed.
          digest: ctx.digest(stableStringify({ id, data, body }))
        }
      })

      const etag = response.headers.get('etag')
      const lastModified = response.headers.get('last-modified')
      // Removed when this response has none. Left from an older one, it was
      // sent again with the next request, and a server that still knew it
      // answered 304 for a payload that is not the one stored here.
      if (etag) ctx.meta.set('etag', etag)
      else ctx.meta.delete('etag')
      if (lastModified) ctx.meta.set('lastModified', lastModified)
      else ctx.meta.delete('lastModified')
      ctx.meta.set('digest', digest)
      ctx.meta.set('configDigest', ctx.config.configDigest)
      ctx.meta.set('fetchedAt', String(Date.now()))
      ctx.save(records)

      return { records, fromCache: false }
    }
  })
}

/** Header names that carry a credential. */
const CREDENTIAL_HEADER =
  /auth|token|secret|key|cookie|session|password|passwd|signature|credential/i

const REDIRECTS = new Set([301, 302, 303, 307, 308])

/** As many as `fetch` follows. */
const MAX_REDIRECTS = 20

/**
 * `fetch`, without handing a credential to another host.
 *
 * Redirected to another origin, `fetch` leaves out `Authorization` and
 * `Cookie`, and sends every other header again. A key in a header of its own,
 * such as `X-Api-Key`, went to whichever host the answer named.
 */
async function request(
  doFetch: typeof globalThis.fetch,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<Response> {
  if (!Object.keys(headers).some(name => CREDENTIAL_HEADER.test(name))) {
    return await doFetch(url, { headers, signal })
  }
  let target = url
  let sent = headers
  for (let hops = 0; ; hops += 1) {
    const response = await doFetch(target, { headers: sent, signal, redirect: 'manual' })
    const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null
    if (location === null) return response
    if (hops === MAX_REDIRECTS) throw new Error('redirected too many times')
    await response.body?.cancel()
    const next = new URL(location, target)
    if (next.origin !== new URL(target).origin) {
      sent = Object.fromEntries(
        Object.entries(sent).filter(([name]) => !CREDENTIAL_HEADER.test(name))
      )
    }
    target = next.href
  }
}

/**
 * The credentials a request sends: credential-like headers (and the token
 * after an `Authorization` scheme, and a Basic password), and the password
 * and credential-like query parameters of the URL.
 */
function credentialsOf(url: string, headers: Record<string, string>): string[] {
  const out: string[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string' || !CREDENTIAL_HEADER.test(name)) continue
    out.push(value)
    const [, scheme, credential] = /^(\S+)\s+(\S+)$/.exec(value.trim()) ?? []
    if (credential === undefined) continue
    out.push(credential)
    if (scheme?.toLowerCase() === 'basic') {
      const decoded = Buffer.from(credential, 'base64').toString('utf8')
      const colon = decoded.indexOf(':')
      if (colon !== -1) out.push(decoded.slice(colon + 1))
    }
  }
  // Read from the text and not with `new URL`, which refuses a relative
  // address: the error saying so prints it. Both as written, which is what a
  // message holds, and decoded, which is what a record would.
  const add = (value: string, decoded: string): void => void out.push(value, decoded)
  const password = /^[^/?#]*\/\/[^/?#:]*:([^/?#]*)@/.exec(url)?.[1]
  if (password) add(password, unescaped(password))
  for (const pair of /\?([^#]*)/.exec(url)?.[1]?.split('&') ?? []) {
    const [[name, value] = ['', '']] = new URLSearchParams(pair)
    if (CREDENTIAL_HEADER.test(name)) add(pair.slice(pair.indexOf('=') + 1), value)
  }
  return out
}

function unescaped(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text // a stray `%`
  }
}

/** Why a request failed. `fetch` says "fetch failed", and why only in the cause. */
function reasonOf(error: unknown): string {
  const { message, cause } = error as Error & { cause?: { message?: string; code?: string } }
  // For a host with two addresses the cause is one error per address, and has
  // a code and no message.
  const why = cause?.message || cause?.code
  return why && !message.includes(why) ? `${message}: ${why}` : message
}

function handleFailure(
  ctx: LoaderContext,
  cached: LoadedRecord[] | undefined,
  policy: RemoteErrorPolicy,
  reason: string
): LoadResult {
  if (policy === 'fail') {
    throw new RemoteFetchError(
      `Collection "${ctx.collection}" could not be fetched: ${reason}`,
      'Set `onError: "cache"` to fall back to the last successful fetch, or "empty" to continue with no records.'
    )
  }
  if (policy === 'empty') {
    ctx.logger.warn(`${ctx.collection}: fetch failed (${reason}); continuing with no records`)
    return { records: [], fromCache: false }
  }
  if (cached) {
    // Loud, because a build that quietly serves yesterday's content is how a
    // stale deploy goes unnoticed.
    ctx.logger.warn(`${ctx.collection}: fetch failed (${reason}); using the last successful fetch`)
    return { records: cached, fromCache: true }
  }
  throw new RemoteFetchError(
    `Collection "${ctx.collection}" could not be fetched and has no cached data: ${reason}`,
    'The first build of a remote collection needs the network. Set `onError: "empty"` to allow an empty first build.'
  )
}
