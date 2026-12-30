/**
 * Credential screening for anything written to disk or printed.
 *
 * Remote loaders are the first part of this tool that handles secrets, and the
 * two obvious ways to leak one are the cache file (which lives in the project
 * and gets committed) and a diagnostic printed into CI logs. Both are screened.
 *
 * Deliberately precise rather than broad. Generic entropy heuristics flag
 * content hashes, and this codebase writes sha1 and sha256 digests everywhere,
 * so a false positive would fail builds for no reason. Two signals are used
 * instead, and they are not equal. A value the build knows to be secret — an
 * environment variable whose NAME looks secret, or a credential a loader sent
 * with its request — is the strong one: it catches a bespoke token no pattern
 * would recognise, and a hit is a leak. A well-known credential SHAPE
 * (`Bearer …`, `ghp_…`) is weak: API documentation says
 * `Authorization: Bearer YOUR_API_TOKEN` in its prose. The builder therefore
 * aborts on a known value and only warns on a shape, unless asked otherwise.
 */

export class SecretLeakError extends Error {
  override readonly name = 'SecretLeakError'
  readonly hint: string
  readonly path: string
  constructor(where: string, path: string, reason: string) {
    super(`Refusing to write a credential into ${where} (at ${path}: ${reason})`)
    this.path = path
    this.hint =
      'Move the value into a header function, which is evaluated per request and never persisted. Values read from the environment must not end up in loader output.'
  }
}

interface Pattern {
  readonly test: RegExp
  readonly reason: string
}

const PATTERNS: readonly Pattern[] = [
  { test: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/, reason: 'looks like a bearer token' },
  { test: /\bsk-[A-Za-z0-9]{16,}/, reason: 'looks like an API secret key' },
  { test: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/, reason: 'looks like a GitHub token' },
  { test: /\bgithub_pat_[A-Za-z0-9_]{20,}/, reason: 'looks like a GitHub fine-grained token' },
  { test: /\bxox[baprs]-[A-Za-z0-9-]{10,}/, reason: 'looks like a Slack token' },
  { test: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, reason: 'looks like an AWS access key id' },
  { test: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, reason: 'is a private key' },
  { test: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, reason: 'looks like a JWT' }
]

/** Names that hold a credential whatever else they say. */
const SECRET_NAME =
  /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|API_KEY|APIKEY)/i

/**
 * `AUTH` as a word of its own (`BASIC_AUTH`, `GITHUB_AUTH`), not inside
 * another (`AUTHOR`, `NEXTAUTH_URL`), and not naming an address (`AUTH_URL`).
 * Matched as a substring it took `NEXTAUTH_URL=https://example.com` for a
 * credential, so a remote page that linked to its own site aborted the build.
 */
const AUTH_NAME = /(?:^|_)AUTH(?:_|$)/i
const ADDRESS_NAME = /_(?:URL|URI|HOST|ORIGIN|DOMAIN|ENDPOINT)$/i

function looksSecret(name: string): boolean {
  return SECRET_NAME.test(name) || (AUTH_NAME.test(name) && !ADDRESS_NAME.test(name))
}

/** Short values produce false positives; a four-character "token" is not one. */
const MIN_SECRET_LENGTH = 8

/** Environment values worth protecting, longest first so the longest wins. */
function secretEnvValues(): string[] {
  const out: string[] = []
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= MIN_SECRET_LENGTH && looksSecret(name)) out.push(value)
  }
  return out.sort((a, b) => b.length - a.length)
}

/** The environment's secret values and `extra`, long enough to mean something. */
function knownValues(
  extra: readonly string[] = [],
  env: Iterable<string> = secretEnvValues()
): string[] {
  const out = new Set(env)
  for (const value of extra) if (value.length >= MIN_SECRET_LENGTH) out.add(value)
  return [...out].sort((a, b) => b.length - a.length)
}

const KNOWN = 'matches an environment variable that looks like a credential'
const SENT = 'matches a credential the loader sent with its request'

export function findSecret(text: string, envValues: readonly string[]): string | undefined {
  for (const value of envValues) {
    if (text.includes(value)) return KNOWN
  }
  return patternIn(text)
}

/** The first credential shape in `text`, as a reason, or undefined. */
function patternIn(text: string): string | undefined {
  for (const pattern of PATTERNS) {
    if (pattern.test.test(text)) return pattern.reason
  }
  return undefined
}

export interface ScreenOptions {
  /**
   * Values known to be credentials besides the environment's, such as the
   * token a loader sends. Containing one throws, like an environment value.
   */
  known?: readonly string[]
  /**
   * Told about a string that only has a credential's shape, instead of
   * throwing. Without it, a shape throws too, as it always did.
   */
  onPattern?: (path: string, reason: string) => void
}

/**
 * Walk a value and throw if any string contains a credential.
 *
 * A hit is an error rather than a redaction: silently dropping a value the
 * caller believes was persisted produces a build that works once and fails
 * mysteriously later. With `onPattern`, only a known value throws; a string
 * that merely has a credential's shape is reported to it.
 */
export function screenForSecrets(value: unknown, where: string, options: ScreenOptions = {}): void {
  screener(options)(value, where)
}

/**
 * `screenForSecrets` for many values under one set of options.
 *
 * Reading the environment is most of the cost of a small value: every
 * `process.env` access crosses into C++, and 10,000 records screened one call
 * each took about 1.5 s, against 40 ms for the walk itself. The environment
 * is read once, when the screener is made.
 */
export function screener(options: ScreenOptions = {}): (value: unknown, where: string) => void {
  const env = new Set(secretEnvValues())
  const known = knownValues(options.known, env)
  return (value, where) => {
    const screen = (text: string, path: string): void => {
      for (const secret of known) {
        if (text.includes(secret)) {
          throw new SecretLeakError(where, path, env.has(secret) ? KNOWN : SENT)
        }
      }
      const reason = patternIn(text)
      if (reason === undefined) return
      if (options.onPattern) options.onPattern(path, reason)
      else throw new SecretLeakError(where, path, reason)
    }
    walk(value, '$', screen, new Set())
  }
}

function walk(
  value: unknown,
  path: string,
  screen: (text: string, path: string) => void,
  seen: Set<object>
): void {
  if (typeof value === 'string') {
    screen(value, path)
    return
  }
  if (value === null || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)

  // A Map and a Set have no entries of their own to list, and both are written
  // to the output.
  if (Array.isArray(value) || value instanceof Set || value instanceof Map) {
    ;[...(value as Iterable<unknown>)].forEach((item, i) =>
      walk(item, `${path}[${i}]`, screen, seen)
    )
    return
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    screen(key, `${path}.${key}`)
    walk(item, `${path}.${key}`, screen, seen)
  }
}

/**
 * Mask credentials in text destined for a terminal or a log.
 *
 * Printing is not persistence, so here a redaction is the right answer: the
 * message still explains what failed, without putting the token in CI output.
 * `known` adds values beyond the environment's, such as a loader's token.
 */
export function redactSecrets(text: string, known: readonly string[] = []): string {
  let out = text
  for (const value of knownValues(known)) out = out.split(value).join('[redacted]')
  for (const pattern of PATTERNS) {
    out = out.replace(new RegExp(pattern.test.source, 'g'), '[redacted]')
  }
  return out
}
