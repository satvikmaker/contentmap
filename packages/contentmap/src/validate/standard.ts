import type { StandardSchemaV1 } from '@standard-schema/spec'

export interface ValidationIssue {
  message: string
  path: string | undefined
}

export type ValidationResult =
  { ok: true; value: Record<string, unknown> } | { ok: false; issues: ValidationIssue[] }

/**
 * Validate against any Standard Schema implementation — zod, valibot, arktype,
 * effect schema. Core depends on `@standard-schema/spec`, which ships zero
 * runtime bytes, and on no validator at all.
 *
 * `input` is `unknown` rather than `InferInput<T>`: the spec's own example uses
 * InferInput, which is wrong here because our input is arbitrary parsed YAML.
 */
export async function validate(
  schema: StandardSchemaV1,
  input: unknown
): Promise<ValidationResult> {
  let result: StandardSchemaV1.Result<unknown>
  try {
    // Sync fast path: arktype and valibot never return a promise, and awaiting
    // unconditionally would cost a microtask per document.
    const pending = run(schema, input)
    result = pending instanceof Promise ? await pending : pending
  } catch (error) {
    // `z.string().transform(s => new URL(s))` throws on a bad value instead of
    // reporting it. That is one document failing its schema; let out of here
    // it ended the whole build with an error that named no file.
    return {
      ok: false,
      issues: [{ message: `The schema threw: ${messageOf(error)}`, path: undefined }]
    }
  }

  if (result.issues) {
    return { ok: false, issues: result.issues.map(toIssue) }
  }
  return { ok: true, value: result.value as Record<string, unknown> }
}

/**
 * zod is asked through its own `safeParseAsync`.
 *
 * Its Standard Schema `validate` tries without waiting first, and starts over
 * when a transform turns out to be async. So each of those ran twice for every
 * document, and the promise of the first run was dropped: one that rejected
 * took the whole process down, with an error that named no file.
 */
function run(
  schema: StandardSchemaV1 & { safeParseAsync?: unknown },
  input: unknown
): ReturnType<StandardSchemaV1['~standard']['validate']> {
  if (schema['~standard'].vendor !== 'zod' || typeof schema.safeParseAsync !== 'function') {
    return schema['~standard'].validate(input)
  }
  return (schema as unknown as Zod)
    .safeParseAsync(input)
    .then(({ data, error }) => (error ? { issues: error.issues } : { value: data }))
}

interface Zod {
  safeParseAsync(
    input: unknown
  ): Promise<{ data?: unknown; error?: { issues: readonly StandardSchemaV1.Issue[] } }>
}

/**
 * Validate a document whose body was put into `field` by us, not its author.
 *
 * A strict schema that does not declare the field refused every document, over
 * a key that is not in any of the files. It is asked again without it. A
 * schema that declares the field, and does not like this body, is not.
 */
export async function validateWithBody(
  schema: StandardSchemaV1,
  raw: Record<string, unknown>,
  field: string | undefined
): Promise<ValidationResult> {
  const result = await validate(schema, raw)
  if (result.ok || field === undefined || !(await refusesField(schema, field))) return result
  delete raw[field]
  return await validate(schema, raw)
}

const refusals = new WeakMap<object, Promise<boolean>>()

/** Whether a schema accepts no value at all for `field`, and does not miss it. */
function refusesField(schema: StandardSchemaV1, field: string): Promise<boolean> {
  let refused = refusals.get(schema)
  if (refused === undefined) {
    refused = askAbout(schema, field)
    refusals.set(schema, refused)
  }
  return refused
}

async function askAbout(schema: StandardSchemaV1, field: string): Promise<boolean> {
  const described = inputJsonSchema(schema)
  if (described !== undefined) {
    return described['additionalProperties'] === false && !declaredFields(schema).includes(field)
  }
  // Not every validator can describe itself, but each one names the field.
  const complains = async (input: Record<string, unknown>): Promise<boolean> => {
    const result = await validate(schema, input)
    return !result.ok && result.issues.some(issue => issue.path === field)
  }
  if (await complains({})) return false
  for (const value of [undefined, '', 'text']) {
    if (!(await complains({ [field]: value }))) return false
  }
  return true
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : String(error)
}

const described = {
  input: new WeakMap<object, Json | null>(),
  output: new WeakMap<object, Json | null>()
}
type Json = Record<string, unknown>

/**
 * What a schema accepts, as JSON Schema, when its validator can say so
 * (Standard JSON Schema: zod from 4.2, arktype from 2.1.28). Undefined when it
 * cannot.
 */
export function inputJsonSchema(schema: StandardSchemaV1): Json | undefined {
  return jsonSchema(schema, 'input')
}

/**
 * Does the validator leave out a field the schema does not declare?
 *
 * zod does, arktype keeps it, and either can be told otherwise. What comes out
 * says which: only an object that never has other fields is closed. False when
 * the validator cannot say, as with a transform around the whole object.
 */
export function dropsUnknownFields(schema: StandardSchemaV1): boolean {
  return jsonSchema(schema, 'output')?.['additionalProperties'] === false
}

function jsonSchema(schema: StandardSchemaV1, side: 'input' | 'output'): Json | undefined {
  const known = described[side].get(schema)
  if (known !== undefined) return known ?? undefined
  let json: Json | null = null
  try {
    const converter = (
      schema['~standard'] as {
        jsonSchema?: Partial<Record<typeof side, (options: object) => Json>>
      }
    ).jsonSchema
    json =
      converter?.[side]?.({
        // The newest draft that editors' language servers fully support.
        target: 'draft-07',
        // JSON has no dates, and by default a validator refuses the whole
        // schema over one: `z.coerce.date()`, which most posts have, left
        // nothing known of the other fields either. These accept anything in
        // that field instead, the first for zod and the second for arktype.
        libraryOptions: {
          unrepresentable: 'any',
          fallback: (part: { base: unknown }) => part.base,
          ...(side === 'input' ? { override: describeInput } : {})
        }
      }) ?? null
  } catch {
    // A construct it still refuses. Nothing here is worth failing a build for.
  }
  described[side].set(schema, json)
  return json ?? undefined
}

interface ZodType {
  _zod: {
    def: {
      type: string
      coerce?: boolean
      in?: ZodType
      shape?: Record<string, ZodType>
    }
  }
}

/** What says something about a value, and nothing about which are valid. */
const ANNOTATIONS = new Set(['title', 'description', 'default', 'examples', 'deprecated', 'id'])

/**
 * Correct what zod says a field takes, where the field is converted first.
 *
 * It describes the result: a number for `z.coerce.number()`, which takes "5" as
 * well. Editors marked values that the build accepts.
 *
 * "This or anything" for most, so that an editor goes on offering the values of
 * an enum. A coerced number or text only loses its type: a bound such as
 * `minimum` speaks of nothing but numbers, and stays right.
 */
function describeInput({ zodSchema, jsonSchema }: { zodSchema: ZodType; jsonSchema: Json }): void {
  const { type, coerce, shape } = zodSchema._zod.def
  if (coerce === true && type !== 'boolean') delete jsonSchema['type']
  else if (coerce === true || takesAnything(zodSchema)) {
    const said: Json = {}
    for (const [key, value] of Object.entries(jsonSchema)) {
      if (ANNOTATIONS.has(key)) continue
      said[key] = value
      delete jsonSchema[key]
    }
    // Asked again for `.describe()` around it, with what this made of it.
    const done = Array.isArray(said['anyOf']) && said['anyOf'].at(-1) === ANYTHING
    if (done) Object.assign(jsonSchema, said)
    else if (Object.keys(said).length > 0) jsonSchema['anyOf'] = [said, ANYTHING]
  }
  const required = jsonSchema['required']
  if (shape === undefined || !Array.isArray(required)) return
  jsonSchema['required'] = required.filter(field => !shape[field] || !takesAnything(shape[field]))
}

const ANYTHING: Json = {}

/** `.catch()` replaces what is wrong, and `z.preprocess()` runs before any check. */
function takesAnything(schema: ZodType): boolean {
  const { type, in: first } = schema._zod.def
  return type === 'catch' || (type === 'pipe' && first?._zod.def.type === 'transform')
}

/**
 * The top-level fields a schema declares, optional ones included. Empty when
 * the validator cannot describe itself: the caller then knows only the fields
 * the validated output happens to hold.
 */
export function declaredFields(schema: StandardSchemaV1): readonly string[] {
  const properties = inputJsonSchema(schema)?.['properties']
  return properties && typeof properties === 'object' ? Object.keys(properties) : []
}

function toIssue(issue: StandardSchemaV1.Issue): ValidationIssue {
  return { message: issue.message, path: dotPath(issue.path) }
}

/**
 * Render an issue path as `nested.deep` / `list[0].a`.
 *
 * The spec allows a segment to be either a PropertyKey or a `{ key }` object.
 * content-collections interpolates the raw array, which yields `nested,deep`
 * and `[object Object]` for every valibot issue.
 */
export function dotPath(
  path: ReadonlyArray<PropertyKey | StandardSchemaV1.PathSegment> | undefined
): string | undefined {
  if (!path || path.length === 0) return undefined
  let out = ''
  for (const segment of path) {
    const key: PropertyKey =
      typeof segment === 'object' && segment !== null && 'key' in segment ? segment.key : segment
    if (typeof key === 'symbol') return undefined
    if (typeof key === 'number') out += `[${key}]`
    else if (out === '') out = String(key)
    else out += `.${String(key)}`
  }
  return out === '' ? undefined : out
}
