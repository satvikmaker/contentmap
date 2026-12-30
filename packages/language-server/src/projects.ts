import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { matcher } from './match.ts'

export type Severity = 'fail' | 'warn' | 'skip' | 'ignore'

/** One collection a file belongs to, as `schema-map.json` lists it. */
export interface Match {
  collection: string
  typeName: string
  /** Absolute path of its JSON Schema. */
  schema: string
  onValidationError: Severity
  /** `ignore` too when the validator keeps the field, since none is lost then. */
  onUnknownField: Severity
}

interface SchemaMap {
  version: number
  root: string
  onValidationError: Severity
  onUnknownField: Severity
  collections: {
    name: string
    typeName: string
    schema: string
    directory: string
    include: string[]
    exclude: string[]
    parser?: string
    dropsUnknownFields: boolean
  }[]
}

interface Project {
  stamp: string
  find: (path: string) => Match[]
}

/** Where core writes the map, below the output directory. */
const MAP = join('json-schema', 'schema-map.json')
/** Parsers that read frontmatter. A collection with another one has none. */
const FRONTMATTER = new Set<string | undefined>([undefined, 'frontmatter', 'frontmatter-only'])
const SKIP = new Set(['node_modules', '.git', '.hg', '.cache', '.next', '.nuxt', '.turbo', 'dist'])
/** Enough for any repository of source, and an end for a home directory. */
const MAX_DIRECTORIES = 20_000
const RESCAN_MS = 30_000

/**
 * The contentmap projects around the files being edited.
 *
 * Found by the map each build writes. Usually that is `.contentmap/` in a
 * directory above the file. It is not when `output.dir` says otherwise, or
 * when an app reads content from beside itself in a monorepo, so the open
 * folders are searched as well.
 */
export class Projects {
  #folders: readonly string[]
  readonly #loaded = new Map<string, Project>()
  #scan: Promise<readonly string[]> | undefined
  #scannedAt = 0

  constructor(folders: readonly string[] = []) {
    this.#folders = folders
  }

  setFolders(folders: readonly string[]): void {
    this.#folders = folders
    this.#scan = undefined
  }

  /** Look for new projects again on the next question. */
  rescan(): void {
    this.#scan = undefined
  }

  /** Every collection a file belongs to, over all projects. */
  async match(path: string): Promise<Match[]> {
    const near: string[] = []
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      near.push(join(dir, '.contentmap', MAP))
      if (dirname(dir) === dir) break
    }
    const found = await this.#ask(near, path)
    if (found.length > 0) return found

    // A file no project claims asks again and again as it is typed in, and a
    // project may be built for the first time while the editor is open.
    if (this.#scan === undefined || Date.now() - this.#scannedAt > RESCAN_MS) {
      this.#scannedAt = Date.now()
      this.#scan = findMaps(this.#folders)
    }
    return await this.#ask(await this.#scan, path)
  }

  async #ask(maps: readonly string[], path: string): Promise<Match[]> {
    const projects = await Promise.all(maps.map(map => this.#load(map)))
    return projects.flatMap(project => project?.find(path) ?? [])
  }

  /** Read again only when it changed: this runs on every key pressed. */
  async #load(map: string): Promise<Project | undefined> {
    let stamp: string
    try {
      const { mtimeMs, size } = await stat(map)
      stamp = `${mtimeMs}:${size}`
    } catch {
      this.#loaded.delete(map)
      return undefined
    }
    const known = this.#loaded.get(map)
    if (known?.stamp === stamp) return known
    try {
      const project = {
        stamp,
        find: finder(JSON.parse(await readFile(map, 'utf8')), dirname(map))
      }
      this.#loaded.set(map, project)
      return project
    } catch {
      // Half written, or from a version that writes it differently. What was
      // read before is still right about most of it.
      return known
    }
  }
}

function finder(map: SchemaMap, dir: string): Project['find'] {
  if (map.version !== 1) return () => []
  const root = resolve(dir, map.root)
  const collections = map.collections
    .filter(({ parser }) => FRONTMATTER.has(parser))
    .map(collection => ({
      directory: resolve(root, collection.directory),
      accepts: matcher(collection.include, collection.exclude),
      match: {
        collection: collection.name,
        typeName: collection.typeName,
        schema: join(dir, collection.schema),
        onValidationError: map.onValidationError,
        onUnknownField: collection.dropsUnknownFields ? map.onUnknownField : 'ignore'
      } satisfies Match
    }))
  return path =>
    collections
      .filter(({ directory, accepts }) => accepts(relative(directory, path).split(sep).join('/')))
      .map(({ match }) => match)
}

/** Every map below the folders, breadth first, so the nearest come first. */
async function findMaps(folders: readonly string[]): Promise<readonly string[]> {
  const found: string[] = []
  let level = [...folders]
  let visited = 0
  while (level.length > 0 && visited < MAX_DIRECTORIES) {
    visited += level.length
    const next: string[] = []
    // Some at a time: a wide level would open more directories than a process may.
    for (let i = 0; i < level.length; i += 64) {
      await Promise.all(
        level.slice(i, i + 64).map(async dir => {
          const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
          for (const entry of entries) {
            if (!entry.isDirectory() || SKIP.has(entry.name)) continue
            const path = join(dir, entry.name)
            if (entry.name === 'json-schema') found.push(join(dir, MAP))
            else next.push(path)
          }
        })
      )
    }
    level = next
  }
  return found.sort()
}
