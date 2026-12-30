import { readFile } from 'node:fs/promises'
import type { Match } from './projects.ts'

export type Json = Record<string, unknown>

/** The document's body, which core puts beside the frontmatter's fields. */
const BODY = 'content'
/** A field without a type, spelled out. */
const ANYTHING = ['string', 'number', 'boolean', 'object', 'array', 'null']

/** The schema of one document, and the names of the fields it declares. */
export async function documentSchema(match: Match): Promise<{ schema: Json; fields: string[] }> {
  const { $comment: _, ...file } = JSON.parse(await readFile(match.schema, 'utf8')) as Json
  const own = (file['definitions'] as Record<string, Json> | undefined)?.[match.typeName]
  // A schema for data files holds one document or a list of them. Frontmatter
  // is always one.
  const document: Json =
    file['if'] !== undefined && own !== undefined
      ? { ...own, definitions: file['definitions'], $defs: file['$defs'] }
      : file
  const properties = { ...(document['properties'] as Record<string, Json> | undefined) }
  const fields = Object.keys(properties)
  // Written below the frontmatter, so nobody wants it offered in there.
  delete properties[BODY]
  return {
    // The completion that fills in every required field is named after it.
    schema: tidy({ title: match.typeName, ...document, properties }) as Json,
    fields
  }
}

/**
 * Adjust a schema to how the YAML service writes what it inserts.
 *
 * - A field that accepts anything, as a date does, was inserted as `date`
 *   without its colon.
 * - `default: []` was inserted as `tags: []`, which is what leaving the field
 *   out means. Without it, the service starts a list.
 */
function tidy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tidy)
  if (value === null || typeof value !== 'object') return value
  const out: Json = {}
  for (const [key, inner] of Object.entries(value)) {
    if (key === 'enum' || key === 'const' || key === 'examples') out[key] = inner
    else if (key === 'default') {
      if (inner === null || typeof inner !== 'object') out[key] = inner
    } else if (key === 'properties') {
      out[key] = Object.fromEntries(
        Object.entries(inner as Json).map(([name, field]) => [name, typed(tidy(field))])
      )
    } else out[key] = tidy(inner)
  }
  return out
}

const TYPED = ['type', 'enum', 'const', '$ref', 'anyOf', 'oneOf', 'allOf', 'if', 'not']

function typed(field: unknown): unknown {
  if (field === null || typeof field !== 'object') return field
  return TYPED.some(key => key in field) ? field : { type: ANYTHING, ...field }
}
