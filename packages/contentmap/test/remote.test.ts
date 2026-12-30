import { describe, expect, it } from 'vitest'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBuilder } from '../src/builder.ts'
import {
  findSecret,
  redactSecrets,
  screenForSecrets,
  SecretLeakError
} from '../src/security/secrets.ts'
import { fixtureTest } from './helpers.ts'

const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

/**
 * A scripted transport, so these tests never touch the network and can assert
 * exactly how many requests were made.
 */
function transport(
  script: (n: number) => { status?: number; body?: string; headers?: Record<string, string> }
) {
  const calls: { headers: Record<string, string> }[] = []
  const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>)
    )
    calls.push({ headers })
    const step = script(calls.length)
    return new Response(step.body ?? '', {
      status: step.status ?? 200,
      headers: step.headers ?? { 'content-type': 'application/json' }
    })
  }
  return { fetchImpl, calls }
}

const RECORDS = JSON.stringify({
  items: [
    { slug: 'v2', version: '2.0.0', notes: 'second' },
    { slug: 'v1', version: '1.0.0', notes: 'first' }
  ]
})

function config(loaderBody: string): string {
  return (
    `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}\n` +
    `import { z } from 'zod'\n` +
    `const releases = defineCollection({\n` +
    `  name: 'releases',\n` +
    `  loader: ${loaderBody},\n` +
    `  schema: z.object({ slug: z.string(), version: z.string(), notes: z.string() })\n` +
    `})\n` +
    `export default defineConfig({ collections: { releases } })\n`
  )
}

/** Serialises a transport into the config, since it runs in a separate module. */
function scriptedLoader(script: string): string {
  return `http({
    url: 'https://example.invalid/releases',
    select: (p) => p.items,
    id: (r) => r.slug,
    fetch: ${script}
  })`
}

const OK_FETCH = `async () => new Response(${JSON.stringify(RECORDS)}, { status: 200, headers: { etag: 'W/"abc"' } })`

describe('secret screening', () => {
  it('recognises well-known credential shapes', () => {
    const shapes = [
      'Bearer abcdefghijklmnop',
      'sk-0123456789abcdefghij',
      'ghp_0123456789abcdefghij',
      'xoxb-1234567890-abcdefghij',
      'AKIAIOSFODNN7EXAMPLE',
      '-----BEGIN RSA PRIVATE KEY-----'
    ]
    for (const s of shapes) expect(findSecret(s, []), s).toBeDefined()
  })

  it('does not flag content hashes', () => {
    // This codebase writes sha1 and sha256 digests everywhere; a generic
    // entropy heuristic would fail builds for no reason.
    expect(findSecret('a'.repeat(40), [])).toBeUndefined()
    expect(findSecret('182e98fbca82680e07758dec99ce0f04bd368c77', [])).toBeUndefined()
    expect(findSecret('hero-b2bbe763.png', [])).toBeUndefined()
  })

  it('catches a bespoke token by matching the environment', () => {
    const value = 'not-a-recognisable-shape-at-all-1234'
    expect(findSecret(`x ${value} y`, [value])).toMatch(/environment/)
  })

  it('refuses to persist a credential, rather than redacting it', () => {
    // Silently dropping a value the caller believes was stored produces a
    // build that works once and fails mysteriously later.
    expect(() => screenForSecrets({ a: { b: 'ghp_0123456789abcdefghij' } }, 'test')).toThrow(
      SecretLeakError
    )
    try {
      screenForSecrets({ a: { b: 'ghp_0123456789abcdefghij' } }, 'test')
    } catch (error) {
      expect((error as SecretLeakError).path).toBe('$.a.b')
    }
  })

  it('looks inside a Set and a Map', () => {
    const known = ['correct-horse-battery']
    for (const value of [
      new Set(['correct-horse-battery']),
      new Map([['key', 'correct-horse-battery']]),
      new Map([['correct-horse-battery', { deep: new Set() }]])
    ]) {
      expect(() => screenForSecrets({ value }, 'a test', { known })).toThrow(SecretLeakError)
    }
  })

  it('masks credentials in text meant for a log', () => {
    expect(redactSecrets('failed with Bearer abcdefghijklmnop')).toBe('failed with [redacted]')
    expect(redactSecrets('GET /a?key=s3cr3t-value-123', ['s3cr3t-value-123'])).toBe(
      'GET /a?key=[redacted]'
    )
  })

  it('reports a shape to onPattern, and still throws on a known value', () => {
    const hits: string[] = []
    const onPattern = (path: string, reason: string): void => void hits.push(`${path}: ${reason}`)
    screenForSecrets({ body: 'Send Authorization: Bearer YOUR_API_TOKEN' }, 'test', { onPattern })
    expect(hits).toEqual(['$.body: looks like a bearer token'])

    // A value the build knows is secret is a leak whatever it looks like.
    expect(() =>
      screenForSecrets({ body: 'token is plain-looking-value' }, 'test', {
        known: ['plain-looking-value'],
        onPattern
      })
    ).toThrow(SecretLeakError)
  })

  it('takes AUTH for a credential name only as a word, and not for an address', () => {
    // `NEXTAUTH_URL` is the site's own address; a remote page linking to it
    // aborted the build as "matches an environment variable".
    const names = ['NEXTAUTH_URL', 'AUTH_URL', 'AUTHOR', 'BASIC_AUTH', 'GITHUB_TOKEN']
    const saved = Object.fromEntries(names.map(n => [n, process.env[n]]))
    try {
      process.env['NEXTAUTH_URL'] = 'https://example.com'
      process.env['AUTH_URL'] = 'https://auth.example.com'
      process.env['AUTHOR'] = 'Jane Q. Writer'
      process.env['BASIC_AUTH'] = 'user:hunter2-hunter2'
      process.env['GITHUB_TOKEN'] = 'not-a-github-shape-0001'
      const leaks = (text: string): boolean => {
        try {
          screenForSecrets({ text }, 'test', { onPattern: () => undefined })
          return false
        } catch (error) {
          if (error instanceof SecretLeakError) return true
          throw error
        }
      }
      expect(leaks('See https://example.com/about and https://auth.example.com')).toBe(false)
      expect(leaks('by Jane Q. Writer')).toBe(false)
      expect(leaks('creds user:hunter2-hunter2')).toBe(true)
      expect(leaks('x not-a-github-shape-0001 y')).toBe(true)
    } finally {
      for (const [n, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[n]
        else process.env[n] = v
      }
    }
  })
})

describe('remote collections', () => {
  fixtureTest('loads records and assigns the ids the loader supplies', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(scriptedLoader(OK_FETCH)))
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    expect(result.documents).toBe(2)

    const index = await readFile(join(fixture.dir, '.contentmap/releases/index.js'), 'utf8')
    expect(index).toContain('"v1"')
    expect(index).toContain('"v2"')
    // sorted by id for reproducible output
    expect(index.indexOf('"v1"')).toBeLessThan(index.indexOf('"v2"'))
  })

  fixtureTest('a duplicate id from the loader is a build error', async ({ fixture }) => {
    const dupe = JSON.stringify({
      items: [
        { slug: 'x', version: '1', notes: 'a' },
        { slug: 'x', version: '2', notes: 'b' }
      ]
    })
    await fixture.write(
      'contentmap.config.ts',
      config(scriptedLoader(`async () => new Response(${JSON.stringify(dupe)}, { status: 200 })`))
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.diagnostics.some(d => d.code === 'CM_DUPLICATE_ID')).toBe(true)
  })

  fixtureTest('a 304 reuses the cache without reparsing', async ({ fixture }) => {
    // The second request must carry If-None-Match and cost no parsing.
    const script = `(() => { let n = 0; return async (_u, init) => {
      n++
      globalThis.__cmCalls = (globalThis.__cmCalls ?? []).concat([init?.headers ?? {}])
      if (n === 1) return new Response(${JSON.stringify(RECORDS)}, { status: 200, headers: { etag: 'W/"abc"' } })
      return new Response('', { status: 304 })
    } })()`
    await fixture.write('contentmap.config.ts', config(scriptedLoader(script)))

    const builder = createBuilder({ root: fixture.dir })
    const first = await builder.build()
    expect(first.documents).toBe(2)

    await rm(join(fixture.dir, '.contentmap/releases'), { recursive: true, force: true })
    const second = await builder.build()
    expect(second.errors).toBe(0)
    expect(second.documents).toBe(2)
  })

  fixtureTest('an offline build falls back to the cache and warns', async ({ fixture }) => {
    const script = `(() => { let n = 0; return async () => {
      n++
      if (n === 1) return new Response(${JSON.stringify(RECORDS)}, { status: 200 })
      throw new Error('getaddrinfo ENOTFOUND example.invalid')
    } })()`
    await fixture.write('contentmap.config.ts', config(scriptedLoader(script)))

    const builder = createBuilder({ root: fixture.dir })
    await builder.build()

    const logs: string[] = []
    builder.on(e => {
      if (e.type === 'log') logs.push(e.message)
    })
    const second = await builder.build()

    expect(second.errors).toBe(0)
    expect(second.documents).toBe(2)
    // Loud: a build quietly serving yesterday's content is how a stale deploy
    // goes unnoticed.
    expect(logs.some(l => l.includes('last successful fetch'))).toBe(true)
  })

  fixtureTest('a connection dropped during the body is a failed request', async ({ fixture }) => {
    const script = `(() => { let n = 0; return async () => {
      n++
      if (n === 1) return new Response(${JSON.stringify(RECORDS)}, { status: 200 })
      return new Response(new ReadableStream({
        start: c => { c.enqueue(new TextEncoder().encode('{"items":[')); c.error(new Error('socket hang up')) }
      }))
    } })()`
    await fixture.write('contentmap.config.ts', config(scriptedLoader(script)))
    const builder = createBuilder({ root: fixture.dir })
    await builder.build()
    const logs: string[] = []
    builder.on(e => void (e.type === 'log' && logs.push(e.message)))
    const second = await builder.build()
    expect([second.errors, second.documents]).toEqual([0, 2])
    expect(
      logs.some(l => l.includes('socket hang up') && l.includes('last successful fetch'))
    ).toBe(true)
  })

  fixtureTest('forgets an etag the latest response did not send', async ({ fixture }) => {
    const script = `(() => { let n = 0; return async (_u, init) => {
      n++
      ;(globalThis.__cmSent ??= []).push(init.headers['If-None-Match'])
      const items = [{ slug: 'v1', version: String(n), notes: '' }]
      return new Response(JSON.stringify({ items }), n === 1 ? { headers: { etag: '"one"' } } : {})
    } })()`
    await fixture.write('contentmap.config.ts', config(scriptedLoader(script)))
    const builder = createBuilder({ root: fixture.dir })
    for (let i = 0; i < 3; i++) await builder.build()
    expect((globalThis as { __cmSent?: unknown[] }).__cmSent).toEqual([
      undefined,
      '"one"',
      undefined
    ])
  })

  fixtureTest('says why a request failed', async ({ fixture }) => {
    // "fetch failed" is all the error itself says, for a host that does not
    // exist and for a server that is not running.
    const causes = [
      `new Error('connect ECONNREFUSED 127.0.0.1:1')`,
      `Object.assign(new AggregateError([]), { code: 'ENOTFOUND' })`
    ]
    const messages: string[] = []
    for (const cause of causes) {
      await fixture.write(
        'contentmap.config.ts',
        config(
          scriptedLoader(`async () => { throw new TypeError('fetch failed', { cause: ${cause} }) }`)
        )
      )
      const { diagnostics } = await createBuilder({ root: fixture.dir }).build()
      messages.push(...diagnostics.map(d => d.message))
    }
    expect(messages).toEqual([
      expect.stringContaining('fetch failed: connect ECONNREFUSED 127.0.0.1:1'),
      expect.stringContaining('fetch failed: ENOTFOUND')
    ])
  })

  fixtureTest('onError "fail" stops the build instead', async ({ fixture }) => {
    const script = `async () => { throw new Error('network down') }`
    await fixture.write(
      'contentmap.config.ts',
      config(`http({
        url: 'https://example.invalid/x',
        select: (p) => p.items, id: (r) => r.slug,
        onError: 'fail',
        fetch: ${script}
      })`)
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBeGreaterThan(0)
    expect(result.diagnostics.some(d => d.code === 'CM_LOADER')).toBe(true)
  })

  fixtureTest('--frozen serves a warm cache without fetching', async ({ fixture }) => {
    const script = `(() => { let n = 0; return async () => {
      n++
      if (n > 1) throw new Error('the network must not be touched when frozen')
      return new Response(${JSON.stringify(RECORDS)}, { status: 200 })
    } })()`
    await fixture.write('contentmap.config.ts', config(scriptedLoader(script)))

    await createBuilder({ root: fixture.dir }).build()
    const frozen = await createBuilder({ root: fixture.dir, frozen: true }).build()
    expect(frozen.errors).toBe(0)
    expect(frozen.documents).toBe(2)
  })

  fixtureTest('--clean keeps the cache it is not responsible for', async ({ fixture }) => {
    // Both flags are documented for CI, and the caches live inside the output
    // directory. If clean takes the cache with it, `build --clean --frozen`
    // wipes the only copy of the remote content and then forbids refetching
    // it — two supported flags that destroy each other.
    const script = `(() => { let n = 0; return async () => {
      n++
      if (n > 1) throw new Error('the network must not be touched when frozen')
      return new Response(${JSON.stringify(RECORDS)}, { status: 200 })
    } })()`
    await fixture.write('contentmap.config.ts', config(scriptedLoader(script)))

    await createBuilder({ root: fixture.dir }).build()
    const result = await createBuilder({ root: fixture.dir, clean: true, frozen: true }).build()

    expect(result.errors).toBe(0)
    expect(result.documents).toBe(2)
  })

  fixtureTest('--frozen serves a cache that holds zero records', async ({ fixture }) => {
    // An empty feed fetched successfully is still a snapshot. It was counted
    // as none, so a frozen build of a collection with nothing in it yet failed
    // with "no cached data", and a 304 for it refetched.
    const script = `(() => { let n = 0; return async () => {
      n++
      if (n > 1) throw new Error('the network must not be touched when frozen')
      return new Response(${JSON.stringify(JSON.stringify({ items: [] }))}, { status: 200 })
    } })()`
    await fixture.write('contentmap.config.ts', config(scriptedLoader(script)))

    expect((await createBuilder({ root: fixture.dir }).build()).errors).toBe(0)
    const frozen = await createBuilder({ root: fixture.dir, frozen: true }).build()

    expect(frozen.diagnostics).toEqual([])
    expect(frozen.documents).toBe(0)
  })

  fixtureTest(
    'a corrupt snapshot warns instead of passing for a cold cache',
    async ({ fixture }) => {
      await fixture.write('contentmap.config.ts', config(scriptedLoader(OK_FETCH)))
      await createBuilder({ root: fixture.dir }).build()
      await writeFile(join(fixture.dir, '.contentmap/.cache/remote/releases.json'), '{"meta":')

      const builder = createBuilder({ root: fixture.dir })
      const warnings: string[] = []
      builder.on(e => {
        if (e.type === 'log' && e.level === 'warn') warnings.push(e.message)
      })
      const result = await builder.build()

      expect(result.errors).toBe(0)
      expect(warnings.some(w => w.includes('releases.json'))).toBe(true)
    }
  )

  fixtureTest('--frozen with a cold cache fails rather than fetching', async ({ fixture }) => {
    await fixture.write('contentmap.config.ts', config(scriptedLoader(OK_FETCH)))
    const result = await createBuilder({ root: fixture.dir, frozen: true }).build()
    expect(result.errors).toBeGreaterThan(0)
    const d = result.diagnostics.find(x => x.code === 'CM_LOADER')
    expect(d?.message).toMatch(/no cached data/)
  })

  fixtureTest('a credential the loader sent never reaches the output', async ({ fixture }) => {
    // The cache lives in the project's output directory and is the obvious
    // place for a token to leak into; the output ships it to every visitor.
    // The token in the header is known to be secret, so a record echoing it
    // aborts before either is written, however ordinary it looks.
    const leaky = JSON.stringify({
      items: [{ slug: 'a', version: '1', notes: 'debug: sent plain-token-0123456789' }]
    })
    await fixture.write(
      'contentmap.config.ts',
      config(`http({
    url: 'https://example.invalid/releases',
    select: (p) => p.items,
    id: (r) => r.slug,
    headers: () => ({ Authorization: 'Token plain-token-0123456789' }),
    fetch: async () => new Response(${JSON.stringify(leaky)}, { status: 200 })
  })`)
    )
    await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(SecretLeakError)
    await expect(readdir(join(fixture.dir, '.contentmap/.cache/remote'))).rejects.toThrow()
    await expect(readdir(join(fixture.dir, '.contentmap/releases'))).rejects.toThrow()
    // `check` screens too.
    await expect(createBuilder({ root: fixture.dir, dryRun: true }).build()).rejects.toThrow(
      SecretLeakError
    )
  })

  fixtureTest('screens every record, whatever digest the loader gives it', async ({ fixture }) => {
    // Clean records were remembered by collection and digest alone, so a
    // loader giving two records one digest had the second skipped.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
const schema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } }
const items = defineCollection({
  name: 'items', schema,
  loader: {
    name: 'same-digest',
    load: async (ctx) => {
      ctx.secret('plain-token-0123456789')
      return {
        fromCache: false,
        records: [
          { id: 'a', digest: 'v1', data: { text: 'clean' } },
          { id: 'b', digest: 'v1', data: { text: 'echo plain-token-0123456789' } }
        ]
      }
    }
  }
})
export default defineConfig({ collections: { items } })
`
    )
    await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(
      /collection "items", record "b"/
    )
  })

  fixtureTest(
    'reads the environment once per collection, not once per record',
    async ({ fixture }) => {
      // Each record was screened by its own screenForSecrets() call, and each
      // call enumerated process.env twice, which crosses into C++ per variable:
      // 10,000 records spent about 1.5 s there, against 40 ms for the walk.
      await fixture.write(
        'contentmap.config.ts',
        `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}
const schema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } }
const items = defineCollection({
  name: 'items', schema,
  loader: {
    name: 'many',
    load: async () => ({
      fromCache: false,
      records: Array.from({ length: 1000 }, (_, i) => ({ id: 'r' + i, digest: 'd' + i, data: { text: 'row ' + i } }))
    })
  }
})
export default defineConfig({ collections: { items } })
`
      )
      const original = process.env
      let enumerations = 0
      process.env = new Proxy(
        { ...original },
        {
          ownKeys: target => {
            enumerations++
            return Reflect.ownKeys(target)
          }
        }
      )
      try {
        const result = await createBuilder({ root: fixture.dir }).build()
        expect(result.documents).toBe(1000)
      } finally {
        process.env = original
      }
      expect(enumerations).toBeLessThan(100)
    }
  )

  describe('a value that only looks like a credential', () => {
    const DOCS = JSON.stringify({
      items: [
        { slug: 'auth', version: '1', notes: 'Send `Authorization: Bearer YOUR_API_TOKEN`.' },
        { slug: 'plain', version: '1', notes: 'nothing here' }
      ]
    })
    const withPolicy = (policy?: string): string =>
      config(
        scriptedLoader(`async () => new Response(${JSON.stringify(DOCS)}, { status: 200 })`)
      ).replace(
        'collections: { releases } }',
        `collections: { releases }${policy === undefined ? '' : `, onSecretPattern: '${policy}'`} }`
      )

    fixtureTest('builds, with a warning naming the record', async ({ fixture }) => {
      // API documentation says `Bearer YOUR_API_TOKEN` in its prose, and that
      // aborted every build as an internal crash.
      await fixture.write('contentmap.config.ts', withPolicy())
      for (const dryRun of [false, true]) {
        const result = await createBuilder({ root: fixture.dir, dryRun }).build()
        expect(result.errors, dryRun ? 'check' : 'build').toBe(0)
        expect(result.diagnostics.map(d => [d.code, d.severity, d.documentId, d.field])).toEqual([
          ['CM_SECRET_PATTERN', 'warning', 'auth', 'notes']
        ])
      }
      expect(await readdir(join(fixture.dir, '.contentmap/.cache/remote'))).toContain(
        'releases.json'
      )

      // Reported on every build, not only the one that fetched it.
      const again = await createBuilder({ root: fixture.dir }).build()
      expect(again.diagnostics.map(d => d.code)).toEqual(['CM_SECRET_PATTERN'])
    })

    fixtureTest("is silent under 'ignore' and fails under 'fail'", async ({ fixture }) => {
      await fixture.write('contentmap.config.ts', withPolicy('ignore'))
      const ignored = await createBuilder({ root: fixture.dir }).build()
      expect(ignored.diagnostics).toEqual([])

      await fixture.write('contentmap.config.ts', withPolicy('fail'))
      await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(SecretLeakError)
    })

    fixtureTest('refuses a misspelt policy', async ({ fixture }) => {
      await fixture.write('contentmap.config.ts', withPolicy('wran'))
      await expect(createBuilder({ root: fixture.dir }).build()).rejects.toThrow(
        /onSecretPattern must be one of/
      )
    })
  })

  fixtureTest('a redirect to another host does not carry the credentials', async ({ fixture }) => {
    // `fetch` drops Authorization there and nothing else, so a key in a header
    // of its own went to whichever host the API named.
    const seen: Record<string, IncomingHttpHeaders> = {}
    const listen = async (name: string, answer: RequestListener) => {
      const server = createServer((request, response) => {
        seen[`${name}${request.url}`] = request.headers
        answer(request, response)
      })
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      return { origin, close: () => new Promise(done => server.close(done)) }
    }
    const other = await listen('other', (_, response) => response.end(RECORDS))
    const api = await listen('api', (request, response) => {
      const location = request.url === '/old' ? '/new' : `${other.origin}/moved`
      response.writeHead(302, { location }).end()
    })
    try {
      await fixture.write(
        'contentmap.config.ts',
        config(`http({
    url: '${api.origin}/old',
    headers: () => ({ 'X-Api-Key': 'key-0123456789', Authorization: 'Bearer abc', Accept: 'text/x' }),
    select: (p) => p.items,
    id: (r) => r.slug
  })`)
      )
      const result = await createBuilder({ root: fixture.dir }).build()
      expect(result.diagnostics).toEqual([])
      expect(result.documents).toBe(2)
    } finally {
      await api.close()
      await other.close()
    }
    // The same host still gets them.
    expect(seen['api/new']).toMatchObject({
      'x-api-key': 'key-0123456789',
      authorization: 'Bearer abc'
    })
    expect(seen['other/moved']).toMatchObject({ accept: 'text/x' })
    expect(seen['other/moved']).not.toHaveProperty('x-api-key')
    expect(seen['other/moved']).not.toHaveProperty('authorization')
  })

  fixtureTest('a failed request does not print the credential it sent', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      config(`http({
    url: 'https://example.invalid/releases?access_token=plain-token-0123456789',
    select: (p) => p.items,
    id: (r) => r.slug,
    onError: 'fail',
    fetch: async (url) => { throw new Error('could not reach ' + url) }
  })`)
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    const message = result.diagnostics.find(d => d.code === 'CM_LOADER')?.message ?? ''
    expect(message).toContain('[redacted]')
    expect(message).not.toContain('plain-token-0123456789')
  })

  fixtureTest('nor one in an address that is escaped, or not complete', async ({ fixture }) => {
    // The message holds the address as it was written, and only the decoded
    // value was looked for. A relative one was not looked at.
    const failing = `fetch: async (url) => { throw new Error('could not reach ' + url) }`
    for (const [url, printed] of [
      ['https://example.invalid/?key=ab%2Bcd%2Fef%3D%3D&page=2', '/?key=[redacted]&page=2'],
      ['https://me:pa%40ss%21word@example.invalid/', '//me:[redacted]@example.invalid/'],
      ['/releases?token=plain-token-0123456789#top', '/releases?token=[redacted]#top']
    ]) {
      await fixture.write(
        'contentmap.config.ts',
        config(`http({ url: '${url}', id: (r) => r.slug, onError: 'fail', ${failing} })`)
      )
      const result = await createBuilder({ root: fixture.dir }).build()
      const message = result.diagnostics.find(d => d.code === 'CM_LOADER')?.message ?? ''
      expect(message).toContain(printed)
    }
  })

  fixtureTest('a changed payload replaces the previous records', async ({ fixture }) => {
    const changed = JSON.stringify({ items: [{ slug: 'v3', version: '3.0.0', notes: 'third' }] })
    const script = `(() => { let n = 0; return async () => {
      n++
      return new Response(n === 1 ? ${JSON.stringify(RECORDS)} : ${JSON.stringify(changed)}, { status: 200 })
    } })()`
    await fixture.write('contentmap.config.ts', config(scriptedLoader(script)))

    const builder = createBuilder({ root: fixture.dir })
    expect((await builder.build()).documents).toBe(2)
    const second = await builder.build()
    expect(second.documents).toBe(1)
    const index = await readFile(join(fixture.dir, '.contentmap/releases/index.js'), 'utf8')
    expect(index).toContain('"v3"')
    expect(index).not.toContain('"v1"')
  })

  fixtureTest(
    'a relative asset in a loader transform resolves from the root',
    async ({ fixture }) => {
      // A loader document has no file, so `./logo.png` was resolved against
      // `dirname("cms:home")`, which is the process's cwd: the build found the
      // image only when it was started from the project directory.
      await fixture.write('logo.png', 'PNG')
      await fixture.write(
        'contentmap.config.ts',
        `import { defineConfig, defineCollection, defineLoader } from ${JSON.stringify(SRC)}\n` +
          `import { z } from 'zod'\n` +
          `const remote = defineCollection({\n` +
          `  name: 'remote',\n` +
          `  loader: defineLoader({ name: 'cms', load: () => ({ fromCache: false, records: [{ id: 'home', data: { title: 'Home' }, digest: 'd1' }] }) }),\n` +
          `  schema: z.object({ title: z.string() }),\n` +
          `  transform: async (doc, ctx) => ({ ...doc, logo: await ctx.asset('./logo.png') })\n` +
          `})\n` +
          `export default defineConfig({ collections: { remote } })\n`
      )
      expect(process.cwd()).not.toBe(fixture.dir)

      const result = await createBuilder({ root: fixture.dir }).build()

      expect(result.diagnostics).toEqual([])
      const doc = await readFile(join(fixture.dir, '.contentmap/remote/home.js'), 'utf8')
      expect(doc).toMatch(/logo-[0-9a-f]{8}\.png/)
    }
  )

  fixtureTest(
    'addWatchFile() in a loader transform invalidates the record',
    async ({ fixture }) => {
      // The loader path dropped the paths a transform declared instead of
      // recording them, so an unchanged record was reused forever and the file
      // was never watched.
      await fixture.write('data/extra.txt', 'one')
      await fixture.write(
        'contentmap.config.ts',
        `import { defineConfig, defineCollection, defineLoader } from ${JSON.stringify(SRC)}\n` +
          `import { readFileSync } from 'node:fs'\n` +
          `import { z } from 'zod'\n` +
          `const extra = ${JSON.stringify(join(fixture.dir, 'data/extra.txt'))}\n` +
          `const releases = defineCollection({\n` +
          `  name: 'releases',\n` +
          `  loader: defineLoader({ name: 'static', load: () => ({ fromCache: false, records: [{ id: 'a', data: { slug: 'a' }, digest: '1' }] }) }),\n` +
          `  schema: z.object({ slug: z.string() }),\n` +
          `  transform: (doc, ctx) => (ctx.addWatchFile(extra), { ...doc, extra: readFileSync(extra, 'utf8') })\n` +
          `})\n` +
          `export default defineConfig({ collections: { releases } })\n`
      )
      const builder = createBuilder({ root: fixture.dir })
      await builder.build()

      await fixture.write('data/extra.txt', 'two')
      await builder.build()

      const doc = await readFile(join(fixture.dir, '.contentmap/releases/a.js'), 'utf8')
      expect(doc).toContain('"two"')
    }
  )

  fixtureTest('a numeric record id is used as a string', async ({ fixture }) => {
    // CMS ids are often numbers, and `id: r => r.id` passed one straight
    // through. The builder called `.split` on it and the whole build died
    // with "record.id.split is not a function", naming no collection.
    const body = JSON.stringify(
      JSON.stringify([
        { id: 101, title: 'Alpha' },
        { id: 102, title: 'Beta' }
      ])
    )
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}\n` +
        `import { z } from 'zod'\n` +
        `const items = defineCollection({\n` +
        `  name: 'items',\n` +
        `  loader: http({ url: 'https://example.invalid/items', id: r => r.id, fetch: async () => new Response(${body}) }),\n` +
        `  schema: z.object({ id: z.number(), title: z.string() })\n` +
        `})\n` +
        `export default defineConfig({ collections: { items } })\n`
    )

    const result = await createBuilder({ root: fixture.dir }).build()

    expect(result.diagnostics).toEqual([])
    expect(result.documents).toBe(2)
    await expect(
      readFile(join(fixture.dir, '.contentmap/items/_101.js'), 'utf8')
    ).resolves.toContain('Alpha')
  })

  fixtureTest('a record with no usable id is reported, not a crash', async ({ fixture }) => {
    const body = JSON.stringify(JSON.stringify([{ title: 'Alpha' }, { slug: 'b', title: 'Beta' }]))
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}\n` +
        `import { z } from 'zod'\n` +
        `const items = defineCollection({\n` +
        `  name: 'items',\n` +
        `  loader: http({ url: 'https://example.invalid/items', id: r => r.slug, fetch: async () => new Response(${body}) }),\n` +
        `  schema: z.object({ title: z.string() })\n` +
        `})\n` +
        `export default defineConfig({ collections: { items } })\n`
    )

    const result = await createBuilder({ root: fixture.dir }).build()

    expect(result.errors).toBe(1)
    const d = result.diagnostics.find(x => x.code === 'CM_LOADER')
    expect(d?.collection).toBe('items')
    expect(d?.message).toMatch(/record 0 .*id/i)
    expect(result.documents).toBe(1)
  })

  fixtureTest('a Date in a record survives the snapshot', async ({ fixture }) => {
    // The snapshot went through plain JSON, so a mapper's Date came back as a
    // string and the next build failed `z.date()` on content nobody touched.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}\n` +
        `import { z } from 'zod'\n` +
        `const releases = defineCollection({\n` +
        `  name: 'releases',\n` +
        `  loader: http({ url: 'https://example.invalid/releases', select: (p) => p.items,\n` +
        `    id: (r) => r.slug, data: (r) => ({ slug: r.slug, at: new Date('2026-01-02T00:00:00Z') }),\n` +
        `    fetch: ${OK_FETCH} }),\n` +
        `  schema: z.object({ slug: z.string(), at: z.date() })\n` +
        `})\n` +
        `export default defineConfig({ collections: { releases } })\n`
    )
    expect((await createBuilder({ root: fixture.dir }).build()).errors).toBe(0)

    const second = await createBuilder({ root: fixture.dir, frozen: true }).build()
    expect(second.diagnostics).toEqual([])
    expect(second.documents).toBe(2)
  })

  fixtureTest('sees an edit inside a Set that `data` returns', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `import { http } from ${JSON.stringify(SRC)}
const schema = { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } }
export default { collections: { tagged: { schema, loader: http({
  url: 'https://example.invalid/tagged',
  id: r => r.id,
  data: r => ({ tags: new Set(r.tags), size: BigInt(r.tags.length) }),
  fetch: async () => new Response(JSON.stringify([{ id: 'a', tags: [globalThis.__cmTag] }]))
}) } } }`
    )
    const builder = createBuilder({ root: fixture.dir })
    const tagged = async (tag: string) => {
      ;(globalThis as { __cmTag?: string }).__cmTag = tag
      expect((await builder.build()).diagnostics).toEqual([])
      return builder.documentsOf('tagged')[0]?.['tags']
    }
    expect(await tagged('one')).toEqual(new Set(['one']))
    expect(await tagged('two')).toEqual(new Set(['two']))
  })

  fixtureTest('a changed mapper re-maps an unchanged payload', async ({ fixture }) => {
    // The payload digest decided whether anything changed, so editing `data`,
    // `id`, `body` or `select` did nothing until the server's content moved —
    // not even with --clean, which keeps the remote cache.
    const loader = (notes: string) => `http({
      url: 'https://example.invalid/releases',
      select: (p) => p.items,
      id: (r) => r.slug,
      data: (r) => ({ ...r, notes: ${notes} }),
      fetch: async () => new Response(${JSON.stringify(RECORDS)}, { status: 200, headers: { etag: 'W/"abc"' } })
    })`
    await fixture.write('contentmap.config.ts', config(loader('r.notes')))
    await createBuilder({ root: fixture.dir }).build()

    await fixture.write('contentmap.config.ts', config(loader('r.notes.toUpperCase()')))
    const second = await createBuilder({ root: fixture.dir, clean: true }).build()

    expect(second.errors).toBe(0)
    const index = await readFile(join(fixture.dir, '.contentmap/releases/index.js'), 'utf8')
    expect(index).toContain('"SECOND"')
  })

  fixtureTest('a changed mapper does not send a conditional request', async ({ fixture }) => {
    // A 304 carries no body, so there would be nothing to re-map.
    const script = `async (_u, init) => {
      if (init?.headers?.['If-None-Match']) return new Response('', { status: 304 })
      return new Response(${JSON.stringify(RECORDS)}, { status: 200, headers: { etag: 'W/"abc"' } })
    }`
    const loader = (notes: string) => `http({
      url: 'https://example.invalid/releases',
      select: (p) => p.items,
      id: (r) => r.slug,
      data: (r) => ({ ...r, notes: ${notes} }),
      fetch: ${script}
    })`
    await fixture.write('contentmap.config.ts', config(loader('r.notes')))
    await createBuilder({ root: fixture.dir }).build()

    await fixture.write('contentmap.config.ts', config(loader("'changed'")))
    await createBuilder({ root: fixture.dir }).build()

    const index = await readFile(join(fixture.dir, '.contentmap/releases/index.js'), 'utf8')
    expect(index).toContain('"changed"')
  })
})

describe("remote collections share the file path's invariants", () => {
  const authorsAndRemote = (loaderScript: string, transform: string) =>
    `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}\n` +
    `import { z } from 'zod'\n` +
    `const authors = defineCollection({\n` +
    `  name: 'authors', directory: 'content/authors', include: '**/*.yaml',\n` +
    `  schema: z.object({ name: z.string() })\n` +
    `})\n` +
    `const releases = defineCollection({\n` +
    `  name: 'releases',\n` +
    `  loader: http({ url: 'https://x.invalid/r', select: p => p.items, id: r => r.slug, fetch: ${loaderScript} }),\n` +
    `  schema: z.object({ slug: z.string(), version: z.string(), notes: z.string() }),\n` +
    `  transform: ${transform}\n` +
    `})\n` +
    `export default defineConfig({ collections: { authors, releases } })\n`

  fixtureTest(
    'a reused record still refreshes when a referenced document changes',
    async ({ fixture }) => {
      // Reuse keyed on the record digest alone is not enough: the record may
      // embed a document that moved underneath it.
      await fixture.write('content/authors/jane.yaml', 'name: Jane')
      await fixture.write(
        'contentmap.config.ts',
        authorsAndRemote(
          `async () => new Response(${JSON.stringify(RECORDS)}, { status: 200 })`,
          'async (doc, ctx) => ({ slug: doc.slug, author: await ctx.resolve(authors, "jane") })'
        )
      )

      const builder = createBuilder({ root: fixture.dir })
      await builder.build()
      expect(await readFile(join(fixture.dir, '.contentmap/releases/v1.js'), 'utf8')).toContain(
        '"Jane"'
      )

      await new Promise(r => setTimeout(r, 10))
      await fixture.write('content/authors/jane.yaml', 'name: Jane Updated')
      await builder.build()
      expect(await readFile(join(fixture.dir, '.contentmap/releases/v1.js'), 'utf8')).toContain(
        '"Jane Updated"'
      )
    }
  )

  fixtureTest('siblings() of records carries no digest into the output', async ({ fixture }) => {
    // The record's digest went into `_meta` and from there into the module
    // of any document that embedded a sibling.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}\n` +
        `import { z } from 'zod'\n` +
        `const releases = defineCollection({\n` +
        `  name: 'releases',\n` +
        `  loader: http({ url: 'https://x.invalid/r', select: p => p.items, id: r => r.slug, fetch: async () => new Response(${JSON.stringify(RECORDS)}, { status: 200 }) }),\n` +
        `  schema: z.object({ slug: z.string(), version: z.string(), notes: z.string() }),\n` +
        `  transform: async (doc, ctx) => ({ slug: doc.slug, others: await ctx.siblings() })\n` +
        `})\n` +
        `export default defineConfig({ collections: { releases } })\n`
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    const v1 = await readFile(join(fixture.dir, '.contentmap/releases/v1.js'), 'utf8')
    expect(v1).toContain('"v2"')
    expect(v1).not.toMatch(/\bdigest\b/)
  })

  fixtureTest('siblings() sees the other records, not an empty list', async ({ fixture }) => {
    // Reading the built entries would return nothing, because they do not
    // exist yet while this collection's own transforms are running.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}\n` +
        `import { z } from 'zod'\n` +
        `const releases = defineCollection({\n` +
        `  name: 'releases',\n` +
        `  loader: http({ url: 'https://x.invalid/r', select: p => p.items, id: r => r.slug, fetch: async () => new Response(${JSON.stringify(RECORDS)}, { status: 200 }) }),\n` +
        `  schema: z.object({ slug: z.string(), version: z.string(), notes: z.string() }),\n` +
        `  transform: async (doc, ctx) => ({ slug: doc.slug, others: (await ctx.siblings()).map(s => s.slug) })\n` +
        `})\n` +
        `export default defineConfig({ collections: { releases } })\n`
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.errors).toBe(0)
    expect(await readFile(join(fixture.dir, '.contentmap/releases/v1.js'), 'utf8')).toContain(
      '"v2"'
    )
    expect(await readFile(join(fixture.dir, '.contentmap/releases/v2.js'), 'utf8')).toContain(
      '"v1"'
    )
  })
})

describe('a loader that returns the wrong thing', () => {
  const mine = (load: string) => config(`{ name: 'mine', load: ${load} }`)

  fixtureTest('is an error that names it, not a crash', async ({ fixture }) => {
    for (const [load, got] of [
      ['() => [{ id: "x", data: {}, digest: "1" }]', 'an array'],
      ['() => undefined', 'undefined'],
      ['() => ({ items: [] })', 'object']
    ] as const) {
      await fixture.write('contentmap.config.ts', mine(load))
      const result = await createBuilder({ root: fixture.dir }).build()
      expect(result.diagnostics).toMatchObject([
        {
          code: 'CM_LOADER',
          collection: 'releases',
          message: `Loader "mine" must return an object with \`records\`, got ${got}`
        }
      ])
    }
  })

  fixtureTest('costs only the records that are wrong', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      mine(
        '() => ({ records: [null, { id: "x", data: { slug: "x", version: "1", notes: "" }, digest: "1" }] })'
      )
    )
    const result = await createBuilder({ root: fixture.dir }).build()
    expect(result.documents).toBe(1)
    expect(result.diagnostics.map(d => d.message)).toEqual([
      expect.stringContaining('Record 0 from loader "mine" has id undefined')
    ])
  })

  fixtureTest('sees an edit to a record without a digest', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      mine(
        `() => ({ records: [{ id: 7, data: { slug: 'x', version: globalThis.__cmVersion, notes: '' } }] })`
      )
    )
    const builder = createBuilder({ root: fixture.dir })
    const build = async (version: string) => {
      ;(globalThis as { __cmVersion?: string }).__cmVersion = version
      const { cacheHits, diagnostics } = await builder.build()
      expect(diagnostics).toEqual([])
      return [cacheHits, builder.documentsOf('releases')[0]?.['version']]
    }
    expect(await build('one')).toEqual([0, 'one'])
    expect(await build('one')).toEqual([1, 'one'])
    expect(await build('two')).toEqual([0, 'two'])
  })
})

describe('what a loader logs', () => {
  fixtureTest('never shows a credential it declared', async ({ fixture }) => {
    // Its errors were redacted and its log lines were not.
    await fixture.write(
      'contentmap.config.ts',
      config(`{ name: 'mine', load: ctx => {
        ctx.secret('correct-horse-battery')
        for (const level of ['info', 'warn', 'debug']) ctx.logger[level]('GET /x?key=correct-horse-battery')
        return { records: [], fromCache: false }
      } }`)
    )
    const builder = createBuilder({ root: fixture.dir })
    const logs: string[] = []
    builder.on(e => void (e.type === 'log' && logs.push(e.message)))
    await builder.build()
    expect(logs.filter(l => l.startsWith('GET'))).toEqual(Array(3).fill('GET /x?key=[redacted]'))
  })
})

describe('cache hygiene', () => {
  fixtureTest('a transform cannot change what the loader stored', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}
import { z } from 'zod'
const posts = defineCollection({
  loader: http({
    url: 'https://example.invalid/x', id: r => r.id, revalidate: { seconds: 3600 },
    fetch: async () => new Response(JSON.stringify([{ id: 'a', tags: ['one'], seo: { keys: [] } }]))
  }),
  schema: z.looseObject({}),
  transform: doc => {
    doc.tags.push('added')
    doc.seo.keys.push('added')
    return doc
  }
})
export default defineConfig({ collections: { posts } })
`
    )
    for (let i = 0; i < 3; i++) {
      const builder = createBuilder({ root: fixture.dir })
      expect((await builder.build()).errors).toBe(0)
      // One more `added` each build, read back from the snapshot.
      expect(builder.documentsOf('posts')[0]).toMatchObject({
        tags: ['one', 'added'],
        seo: { keys: ['added'] }
      })
    }
  })

  fixtureTest('removes caches for collections that leave the config', async ({ fixture }) => {
    const two =
      `import { defineConfig, defineCollection, http } from ${JSON.stringify(SRC)}\n` +
      `import { z } from 'zod'\n` +
      `const releases = defineCollection({\n` +
      `  name: 'releases',\n` +
      `  loader: http({ url: 'https://x.invalid/r', select: p => p.items, id: r => r.slug, fetch: async () => new Response(${JSON.stringify(RECORDS)}, { status: 200 }) }),\n` +
      `  schema: z.object({ slug: z.string(), version: z.string(), notes: z.string() }),\n` +
      `  transform: async (doc, ctx) => ({ slug: doc.slug, n: await ctx.cache({ s: doc.slug }, () => 1) })\n` +
      `})\n`

    await fixture.write(
      'contentmap.config.ts',
      `${two}export default defineConfig({ collections: { releases } })\n`
    )
    await createBuilder({ root: fixture.dir }).build()
    expect(await readdir(join(fixture.dir, '.contentmap/.cache/remote'))).toContain('releases.json')
    expect(await readdir(join(fixture.dir, '.contentmap/.cache/transforms'))).toContain(
      'releases.json'
    )

    // The collection is gone; its caches must go with it.
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}\n` +
        `import { z } from 'zod'\n` +
        `const other = defineCollection({ name: 'other', directory: 'content/o', include: '**/*.md', schema: z.object({ title: z.string() }) })\n` +
        `export default defineConfig({ collections: { other } })\n`
    )
    await fixture.write('content/o/a.md', '---\ntitle: A\n---\nx')
    await createBuilder({ root: fixture.dir }).build()

    expect(await readdir(join(fixture.dir, '.contentmap/.cache/remote'))).not.toContain(
      'releases.json'
    )
    expect(await readdir(join(fixture.dir, '.contentmap/.cache/transforms'))).not.toContain(
      'releases.json'
    )
  })
})
