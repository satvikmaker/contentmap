import {
  booleanOf,
  callsTo,
  dateDefault,
  declarationOf,
  entriesOf,
  objectOf,
  parse,
  prop,
  resolveObject,
  short,
  stringOf,
  text,
  ts,
  unwrap,
  type Entry
} from '../ts.ts'
import { isBoundWithin, isReference, topLevelBindings } from '../carry.ts'
import {
  BLANK_DATE,
  propertyKey,
  reindent,
  spreadOptions,
  textDates,
  UNFILLED_DEFAULT,
  type CollectionPlan,
  type ConfigProp,
  type EmitPlan
} from '../emit.ts'
import { afterBuildValue, documentsOf, objectLiteral, type HookSource } from '../hook.ts'
import type { Note } from '../types.ts'

/**
 * velite's `s` is zod plus about a dozen helpers of its own.
 *
 * The plain zod surface passes straight through — `s.string()` is `z.string()`.
 * The helpers are the interesting part: most of them are not validation at all
 * but build-time work that contentmap does in a transform, so they cannot be
 * rewritten as a schema field and are reported instead of being faked.
 */
interface Helper {
  /** What to put in the schema, if anything. */
  schema?: string
  /**
   * What it becomes inside another schema — `s.array(s.image())` — where the
   * field cannot simply be dropped. Defaults to `schema`, then `z.unknown()`.
   */
  nested?: string
  message: string
  hint: string
  kind: Note['kind']
  /** Package the replacement needs. */
  install?: string
}

const HELPERS: Record<string, Helper> = {
  isodate: {
    schema: 'z.coerce.date()',
    kind: 'review',
    message: 'became z.coerce.date()',
    hint:
      'velite stored an ISO string; this gives you a real Date. To keep the string, use ' +
      `\`z.coerce.date().transform(d => d.toISOString())\`. ${BLANK_DATE}`
  },
  slug: {
    schema: 'z.string().optional()',
    kind: 'review',
    message: 'contentmap derives a slug for you',
    hint:
      'Use `ctx.meta.slug` in a transform and drop the field, unless the frontmatter sets it. velite ' +
      'also refused one that was not unique, was reserved, or was not 3 to 200 letters, digits and ' +
      'hyphens; nothing checks that now.'
  },
  markdown: {
    nested: 'z.string()',
    kind: 'manual',
    message: 'rendering is a transform in contentmap, not a schema field',
    hint:
      'Add `content: z.string()` and, in transform, `html: await ctx.markdown()`. ' +
      'Register a renderer: `renderer: markdown()` from @contentmap/markdown.',
    install: '@contentmap/markdown'
  },
  mdx: {
    nested: 'z.string()',
    kind: 'manual',
    message: 'MDX compiles through @contentmap/mdx',
    hint:
      'Install @contentmap/mdx, set `mdx: mdx({ minify: true })` on the config, and add ' +
      '`code: await ctx.mdx()` to transform. velite produced the same function-body string, ' +
      'minified — `minify: true` matches it and needs esbuild, which is an optional peer.',
    install: '@contentmap/mdx'
  },
  image: {
    // The frontmatter value is a path string; only the processing moves.
    // Dropping the field would make it unknown frontmatter and get it reported.
    schema: 'z.string()',
    kind: 'manual',
    message: 'stayed a string; the processing moves to a transform',
    hint:
      'Declare the path as `z.string()` and call `ctx.image(doc.cover)` in transform, which ' +
      'returns src, dimensions and a placeholder. Needs @contentmap/image.',
    install: '@contentmap/image'
  },
  file: {
    schema: 'z.string()',
    kind: 'manual',
    message: 'stayed a string; the copying moves to a transform',
    hint: 'Declare it as `z.string()` and copy it with `ctx.emitFile()` in transform.'
  },
  excerpt: {
    nested: 'z.string()',
    kind: 'manual',
    message: 'contentmap computes excerpts in a transform',
    hint: 'Add `excerpt: await ctx.excerpt()` to transform. Takes the same length option.'
  },
  toc: {
    kind: 'manual',
    message: 'contentmap builds the table of contents in a transform',
    hint: 'Add `toc: await ctx.toc()` to transform.'
  },
  metadata: {
    kind: 'manual',
    message: "velite's metadata is reading time, which contentmap exposes on the context",
    hint: 'Add `metadata: await ctx.readingTime()` to transform.'
  },
  raw: {
    // No schema field: contentmap puts the body in `content` and nowhere
    // else, so a `raw: z.string()` field was never filled and every document
    // failed on it. The generated transform copies `ctx.body` in instead.
    nested: 'z.string()',
    kind: 'review',
    message: 'is filled from the body in transform, with `ctx.body`',
    hint: 'contentmap hands the body to the transform rather than to a schema field.'
  },
  path: {
    nested: 'z.string().optional()',
    kind: 'review',
    message: 'is filled in transform, with `ctx.meta.path`',
    hint: 'Nothing in the frontmatter holds the path. `ctx.meta.slug` may be all you need.'
  },
  unique: {
    // Kept as the string it is. Dropping it took the value off every
    // document and reported it as an unknown field.
    schema: 'z.string()',
    kind: 'manual',
    message: 'stayed a string; contentmap has no built-in uniqueness check',
    // `ctx.documents()` on the collection's own name is a cycle, which is
    // where the previous hint led. siblings() is the other documents.
    hint:
      'Check it in transform against the other documents in the collection: ' +
      '`if ((await ctx.siblings()).some(other => other.FIELD === doc.FIELD)) ' +
      "throw new Error('FIELD is not unique')`. Reading the collection itself through " +
      '`ctx.documents()` is a cycle.'
  }
}

/** `s.path()` with a function chained on it, which the transform runs. */
const PATH_CHAIN: Helper = {
  ...HELPERS['path']!,
  message: 'is filled in transform, by running what was chained on it with `ctx.meta.path`'
}

/**
 * What velite never reads, whatever the pattern says: a file whose name starts
 * with an underscore, which is where drafts are kept.
 *
 * Its own glob is `**\/_*`, which leaves the files in a `_drafts` directory
 * alone. Here that would leave them out too, so the dot is asked for.
 */
const UNDERSCORED = '**/_*.*'

interface Context {
  notes: Note[]
  carry: ts.Node[]
  install: Set<string>
  /** The local name velite's `s` was imported as. */
  s: string
  toZod(code: string): string
}

export function migrateVelite(file: ts.SourceFile): EmitPlan {
  const notes: Note[] = []
  const collections: CollectionPlan[] = []
  const s = schemaName(file)
  const defineSchema = importedAs(file, 'defineSchema')
  const context: Context = {
    notes,
    carry: [],
    install: new Set(),
    s,
    toZod: code => schemaToZod(code, s, defineSchema)
  }

  // `defineConfig` only adds types, and velite loads a plain object as well.
  const configCall = callsTo(file, 'defineConfig')[0]
  const configObject = resolveObject(file, configCall ? configCall.arguments[0] : exported(file))
  notes.push(...spreadOptions(file, configObject))
  const rootExpr = configObject && prop(configObject, 'root')
  const root = stringOf(rootExpr) ?? (rootExpr ? { code: text(rootExpr) } : 'content')
  if (rootExpr) context.carry.push(rootExpr)

  const collectionsExpr = configObject && prop(configObject, 'collections')
  const collectionsObject = resolveObject(file, collectionsExpr)
  const unfollowed = (node: ts.Node): void => {
    notes.push({
      kind: 'manual',
      subject: 'collections',
      message: `\`${short(node)}\` could not be followed, so the collections it adds were not migrated`,
      hint: 'Add them to the generated config by hand.'
    })
  }
  if (collectionsExpr && !collectionsObject) unfollowed(collectionsExpr)
  const entries = collectionsObject ? entriesOf(file, collectionsObject, unfollowed) : []

  for (const { name: key, value } of entries) {
    const object = resolveObject(file, value)
    if (!object) {
      notes.push({
        kind: 'manual',
        subject: key,
        message: 'could not be followed to a collection definition'
      })
      continue
    }

    const plan: CollectionPlan = {
      key,
      // velite's `name` is the singular type name, not the collection key.
      name: key,
      // velite globs from `root`; contentmap globs from `directory`.
      directory: root,
      exclude: UNDERSCORED,
      fields: []
    }
    notes.push(...spreadOptions(file, object, key))
    const typeName = stringOf(prop(object, 'name'))
    if (typeName !== undefined) plan.typeName = typeName
    const pattern = prop(object, 'pattern')
    // A pattern built from a const or a template used to be left out, and the
    // build stopped on a collection with no `include`.
    if (pattern) {
      plan.include = stringOf(pattern) ?? patternList(pattern) ?? { code: text(pattern) }
      context.carry.push(pattern)
    }
    if (prop(object, 'single')?.kind === ts.SyntaxKind.TrueKeyword) plan.single = true

    translateSchema(file, prop(object, 'schema'), key, plan, context)
    collections.push(plan)
  }

  for (const [key, message] of [
    ['markdown', 'markdown options move to the renderer you register'],
    ['mdx', 'MDX options move to `mdx()` from @contentmap/mdx'],
    ['loaders', 'contentmap calls these parsers; register them with defineParser']
  ] as const) {
    if (configObject && prop(configObject, key)) {
      notes.push({
        kind: key === 'mdx' ? 'unsupported' : 'review',
        subject: key,
        message,
        hint: 'Not carried over. See the contentmap README for the equivalent.'
      })
    }
  }

  if (collections.length > 0) {
    notes.push({
      kind: 'review',
      subject: 'exclude',
      message: `every collection has \`exclude: '${UNDERSCORED}'\`, because velite never read a file whose name starts with \`_\``,
      hint: 'Remove it from a collection that should read them.'
    })
    const dates = textDates(file, 'velite')
    if (dates) notes.push(dates)
  }

  const configProps: ConfigProp[] = []

  // velite prints a schema violation as `info`, keeps the document and exits
  // 0; contentmap fails the build. Migrating a real project, that difference
  // turned a green build red on one description three characters over its own
  // `.max(100)` — worth knowing, but not as a broken build on day one. `warn`
  // is what velite was already doing.
  //
  // Not with `strict: true`, which makes velite throw on the first violation.
  // That is contentmap's own default, and `warn` would have published what
  // both tools were there to stop.
  const strict = configObject && prop(configObject, 'strict')
  const isStrict = strict ? booleanOf(strict) : false
  if (isStrict === true) {
    notes.push({
      kind: 'review',
      subject: 'strict',
      message:
        'dropped — failing the build on a schema violation is what contentmap does by default'
    })
  } else {
    if (strict && isStrict === undefined) {
      context.carry.push(strict)
      configProps.push(`onValidationError: (${text(strict)}) ? 'fail' : 'warn'`)
    } else {
      configProps.push("onValidationError: 'warn'")
    }
    notes.push({
      kind: 'review',
      subject: 'onValidationError',
      message: 'velite treated schema violations as advice; contentmap fails the build',
      hint:
        "Set to 'warn' to keep velite's behaviour — the violation is reported and the document " +
        "is kept. Remove it, or set 'fail', once the content is clean."
    })
  }

  // velite's output block maps onto contentmap's field for field, the
  // `[hash:6]` token included, so it is converted rather than reported. It was
  // not read at all before: `data` moves where documents are written and
  // `assets`/`base`/`name` decide where copied files land and what URL they
  // get, and dropping them silently changed the build without saying so.
  const output = configObject && prop(configObject, 'output')
  const outputObject = resolveObject(file, output)
  if (outputObject) {
    const EQUIVALENT = {
      data: 'dir',
      assets: 'assets',
      base: 'assetsBase',
      name: 'assetsName',
      clean: 'clean'
    } as const
    const mapped: string[] = []
    for (const [from, to] of Object.entries(EQUIVALENT)) {
      const value = prop(outputObject, from)
      if (!value) continue
      // `clean: !isProd` needs `isProd` to come along, or the config throws.
      context.carry.push(value)
      // Re-quote strings rather than copying the source text, so the emitted
      // config does not mix quote styles with the lines around it.
      const string = stringOf(value)
      mapped.push(
        `${to}: ${string === undefined ? text(value) : `'${string.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`}`
      )
    }
    if (mapped.length) configProps.push(`output: { ${mapped.join(', ')} }`)
    // A key with no equivalent would otherwise go the way the whole block used
    // to: not read, not reported, and quietly not doing what it says.
    const unknown = (what: string): void => {
      notes.push({
        kind: 'unsupported',
        subject: 'output',
        message: `\`${what}\` has no equivalent on contentmap's output`,
        hint: 'Not carried over. contentmap maps data, assets, base, name and clean.'
      })
    }
    for (const { name } of entriesOf(file, outputObject, node => unknown(short(node)))) {
      if (!(name in EQUIVALENT)) unknown(name)
    }
  } else if (output) {
    notes.push({
      kind: 'manual',
      subject: 'output',
      message: `\`${short(output)}\` could not be followed, so the output settings were not carried over`,
      hint:
        'velite `data` is contentmap `output.dir`, `base` is `assetsBase`, `name` is ' +
        '`assetsName`; `assets` and `clean` keep their names.'
    })
  }

  // complete runs once the build is done, handed every collection's documents
  // — exactly afterBuild's moment — so it is kept as written and given them.
  const complete = configObject && prop(configObject, 'complete')
  if (complete) {
    context.carry.push(complete)
    // The keys as they are now: normalising a plan renames them in place.
    const documents = collections.map(({ key, single = false }) => ({ key, single }))
    const source: HookSource = {
      fn: complete,
      comment: "velite's collections, rebuilt from contentmap's documents",
      argument: (names, ctx) =>
        objectLiteral(documents.map(each => [propertyKey(each.key), documentsOf(each, names, ctx)]))
    }
    configProps.push(names => `afterBuild: ${afterBuildValue([source], names)}`)
    notes.push({
      kind: 'review',
      subject: 'complete',
      message: 'became `afterBuild`, called with the collections it expects',
      hint: '`ctx.writeFile` also skips unchanged files and never triggers a rebuild.'
    })
    const fn = (complete as { parameters?: ts.NodeArray<ts.ParameterDeclaration> }).parameters
    if (fn && fn.length > 1) {
      notes.push({
        kind: 'manual',
        subject: 'complete',
        message: "its second argument — velite's resolved config — has no equivalent",
        hint: 'Read what it needs from your own config module instead.'
      })
    }
  }

  // prepare ran before output was written, and could change it or suppress
  // it. Nothing in contentmap runs at that point, so it cannot simply move.
  if (configObject && prop(configObject, 'prepare')) {
    notes.push({
      kind: 'manual',
      subject: 'prepare',
      message: 'ran before output was written and could change it; contentmap has no hook there',
      hint:
        "Move changes to documents into each collection's `transform`. If it only wrote files, " +
        'it belongs in `afterBuild`.'
    })
  }

  const install = [...context.install]
  return {
    imports: [
      { module: 'contentmap', names: ['defineCollection', 'defineConfig'] },
      { module: 'zod', names: ['z'] }
    ],
    collections,
    configProps,
    notes,
    carry: context.carry,
    install,
    // Carried schema fragments — `const tags = s.array(s.string())` — speak
    // velite's `s` too, and have to come across as zod like everything else,
    // helpers included: renaming `s.isodate()` to `z.isodate()` gave a
    // config that threw on load. Carried after this returns, so what they
    // report and install is added as they are rewritten.
    vocabulary: {
      names: new Set([
        s,
        ...(defineSchema === undefined ? [] : [defineSchema]),
        // Beside `s`, `z` is zod there and zod here.
        ...(importedAs(file, 'z') === 'z' ? ['z'] : [])
      ]),
      rewrite: code => {
        const declaration = parse(code)
        reportVeliteOnly(declaration, { subject: declaredIn(declaration) }, notes)
        return carriedToZod(code, context, (helper, where) => {
          const spec = HELPERS[helper]!
          notes.push({
            kind: spec.kind,
            subject: `${where} (s.${helper})`,
            message: `became \`${nestedSchema(spec)}\` in code carried over as it was`,
            hint: spec.hint.replaceAll('FIELD', 'the field')
          })
          if (spec.install && !install.includes(spec.install)) install.push(spec.install)
        })
      }
    }
  }
}

/**
 * A carried declaration with each velite helper replaced as it is inside a
 * schema, then `s.` written as `z.`.
 *
 * The helper could be the whole fragment, `const cover = s.image()`, or deep
 * inside one; either way it is not a field the translator can drop, so it
 * takes its nested form.
 */
function carriedToZod(
  code: string,
  context: Context,
  report: (helper: string, where: string) => void
): string {
  const file = parse(code)
  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    if (helperOf(node, context.s)) calls.push(node as ts.CallExpression)
    else ts.forEachChild(node, visit)
  }
  visit(file)
  let out = code
  for (const call of [...calls].reverse()) {
    const replacement = replacementOf(call, context.s, false)
    out = out.slice(0, call.getStart()) + replacement + out.slice(call.getEnd())
  }
  for (const call of calls) {
    if (staysString(call, context.s)) continue
    report(helperOf(call, context.s)!, declaredName(call) ?? short(call))
  }
  return context.toZod(out)
}

/**
 * `code` with velite's `s` spelled `z`.
 *
 * On the syntax tree. As text, `s.`, it missed the chains prettier breaks
 * after the `s`, and the config threw `s is not defined` on load; and it
 * found the parameter in `.map(s => s.trim())`, and the end of a sentence in
 * an error message.
 *
 * velite's `s` is zod 3, and the zod a new project installs is 4. Where the
 * same call means something else there, it is written the way both read it.
 */
function schemaToZod(code: string, s: string, defineSchema: string | undefined): string {
  const file = parse(code)
  const edits: { start: number; end: number; text: string }[] = []
  const insert = (at: number, text: string): void => void edits.push({ start: at, end: at, text })
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      node.text === s &&
      isReference(node) &&
      !isBoundWithin(node, file)
    ) {
      const shorthand = ts.isShorthandPropertyAssignment(node.parent)
      edits.push({
        start: node.getStart(),
        end: node.getEnd(),
        text: shorthand ? `${s}: z` : 'z'
      })
    }
    // `defineSchema(() => s.enum([…]))` returns the function it is given, so
    // what is in the parentheses is all of it.
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === defineSchema
    ) {
      edits.push({ start: node.expression.getStart(), end: node.expression.getEnd(), text: '' })
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: target, name } = node.expression
      const [argument] = node.arguments
      // `s.record(value)`: zod 4 before 4.4 requires the key schema, and reads
      // the only argument as that.
      if (
        name.text === 'record' &&
        ts.isIdentifier(target) &&
        target.text === s &&
        argument &&
        node.arguments.length === 1
      ) {
        insert(argument.getStart(), 'z.string(), ')
      }
      // `updated:` left blank is null, and a coerced null is 1 January 1970.
      if (name.text === 'optional' && isCoercedDate(target, true)) {
        edits.push({ start: name.getStart(), end: name.getEnd(), text: 'nullish' })
      }
      if (name.text === 'default' && argument && isCoercedDate(target)) {
        const [before, after] = dateDefault(argument)
        insert(argument.getStart(), before)
        insert(argument.getEnd(), after)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  let out = code
  // From the end, so the earlier offsets stay valid; and at the same place, a
  // replacement before what goes in front of it.
  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  }
  return out
}

/**
 * What a schema does that velite's `s` made possible and zod does not, said
 * where it is found.
 *
 * velite hands `.transform()` and `.superRefine()` the file being read, as
 * `meta`; its own documentation builds a `timestamp()` helper on it. zod
 * passes no such thing, so the moved code stopped the build on the first
 * document, reading `path` of undefined, with nothing in the report about it.
 */
function reportVeliteOnly(
  root: ts.Node,
  note: Pick<Note, 'collection' | 'subject'>,
  notes: Note[]
): void {
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const callback = node.arguments.find(readsMeta)
      if (callback) {
        notes.push({
          kind: 'manual',
          ...note,
          message: `its \`.${node.expression.name.text}()\` reads \`meta\`, the file velite passes it, which zod does not`,
          hint:
            "As it stands the build fails on it. Move it to the collection's `transform`, where " +
            '`ctx.meta` names the file and `ctx.body` is its text.'
        })
      }
      if (node.expression.name.text === 'default' && fillsItsFields(node.expression.expression)) {
        notes.push({ ...UNFILLED_DEFAULT, ...note })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
}

/** Whether a method chain starts at an `.object({ … })` with a default on some field. */
function fillsItsFields(node: ts.Expression): boolean {
  let base = node
  while (ts.isCallExpression(base) && ts.isPropertyAccessExpression(base.expression)) {
    const { expression: target, name } = base.expression
    if (name.text === 'object' && ts.isIdentifier(target)) {
      return callsTo(base, 'default').length > 0
    }
    base = target
  }
  return false
}

/** Whether a function takes `meta` from its second parameter, either way of writing it. */
function readsMeta(node: ts.Expression): boolean {
  const fn = unwrap(node)
  if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return false
  const second = fn.parameters[1]?.name
  if (!second) return false
  if (ts.isObjectBindingPattern(second)) {
    return second.elements.some(
      element => (element.propertyName ?? element.name).getText() === 'meta'
    )
  }
  let found = false
  const visit = (child: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(child) &&
      child.name.text === 'meta' &&
      child.expression.getText() === second.getText()
    ) {
      found = true
    }
    ts.forEachChild(child, visit)
  }
  visit(fn.body)
  return found
}

/** Whether a method chain starts at `z.coerce.date()`, which `s.isodate()` has become. */
function isCoercedDate(node: ts.Expression, orWasOne = false): boolean {
  let base = node
  while (ts.isCallExpression(base) && ts.isPropertyAccessExpression(base.expression)) {
    const { expression: target, name } = base.expression
    // Whatever a `.transform()` returns is no longer the date.
    if (!orWasOne && (name.text === 'transform' || name.text === 'pipe')) return false
    if (name.text === 'date' && ts.isPropertyAccessExpression(target)) {
      return target.name.text === 'coerce'
    }
    base = target
  }
  return false
}

/** What the config exports by default. */
function exported(file: ts.SourceFile): ts.Expression | undefined {
  return file.statements.find(ts.isExportAssignment)?.expression
}

/** The name a carried declaration gives, for the report. */
function declaredIn(file: ts.SourceFile): string {
  const [name] = topLevelBindings(file).keys()
  return name ?? short(file)
}

/** The top-level name a node is declared under, `gallery` in `const gallery = …`. */
function declaredName(node: ts.Node): string | undefined {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) return current.name.text
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text
  }
  return undefined
}

/**
 * The name `s` was imported under: `import { s } from 'velite'`, or an alias.
 * velite exports its plain zod as well, as `z`, which some configs use alone.
 */
function schemaName(file: ts.SourceFile): string {
  return importedAs(file, 's') ?? importedAs(file, 'z') ?? 's'
}

/** The local name of one of velite's exports, if the config imports it. */
function importedAs(file: ts.SourceFile, exportName: string): string | undefined {
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue
    if (statement.moduleSpecifier.text !== 'velite') continue
    const named = statement.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const element of named.elements) {
      if ((element.propertyName ?? element.name).getText() === exportName) return element.name.text
    }
  }
  return undefined
}

/**
 * Pull fields out of `s.object({ … })`.
 *
 * Anything that is not a plain object literal — a union, a call chain, a
 * variable — is reported rather than guessed at.
 */
function translateSchema(
  file: ts.SourceFile,
  schema: ts.Expression | undefined,
  key: string,
  plan: CollectionPlan,
  context: Context
): void {
  const { notes } = context
  const object = objectSchema(file, schema, context.s)
  if (!object) {
    if (schema) {
      notes.push({
        kind: 'manual',
        collection: key,
        subject: 'schema',
        message: 'is not a plain `s.object({ … })`, so it was carried over unchanged',
        hint: 'Check it validates what velite did; its helpers were replaced as they are inside a field.'
      })
      reportVeliteOnly(schema, { collection: key, subject: 'schema' }, notes)
      // Helpers replaced in place, as in a field, rather than renamed to zod
      // methods that do not exist.
      plan.schema = carriedToZod(text(schema), context, helper => {
        const spec = HELPERS[helper]!
        notes.push({
          kind: spec.kind,
          collection: key,
          subject: `schema (s.${helper})`,
          message: `became \`${nestedSchema(spec)}\` inside the schema`,
          hint: spec.hint.replaceAll('FIELD', 'the field')
        })
        if (spec.install) context.install.add(spec.install)
      })
      context.carry.push(schema)
    }
    return
  }

  if (['transform', 'refine', 'superRefine'].some(method => object.dropped.has(method))) {
    notes.push({
      kind: 'manual',
      collection: key,
      subject: 'schema',
      message: 'had a .transform/.refine chain that was not carried over',
      hint: 'contentmap runs `transform` on the collection instead. Move the logic there.'
    })
  }
  if (object.dropped.has('strict')) {
    notes.push({
      kind: 'manual',
      collection: key,
      subject: 'schema',
      message: 'had a .strict() that was not carried over',
      hint:
        "Set `onUnknownField: 'fail'` on the config to refuse fields the schema does not name. On " +
        'the schema itself, `.strict()` would also refuse the body, which contentmap validates ' +
        'with the frontmatter.'
    })
  }
  if (object.kept.length > 0) {
    plan.schemaChain = object.kept
      .map(call => `.${call.method}(${call.arguments.map(text).join(', ')})`)
      .join('')
    context.carry.push(...object.kept.flatMap(call => call.arguments))
  }

  let needsBody = false
  /** Fields the transform fills in, and with what: velite's `s.raw()`, for one. */
  const filled: [name: string, code: string][] = []
  const entries = new Map<string, Entry>()
  for (const shape of object.shapes) {
    const found = entriesOf(file, shape, node =>
      notes.push({
        kind: 'manual',
        collection: key,
        subject: 'schema',
        message: `\`${short(node)}\` could not be followed, so the fields it adds were not carried over`,
        hint: 'Add them to the schema by hand.'
      })
    )
    for (const entry of found) entries.set(entry.name, entry)
  }
  for (const { name, value } of entries.values()) {
    const { code, uses } = replaceHelpers(value, context.s)
    const readsPath = readsItsPath(value, context.s)
    for (const { helper, nested } of uses) {
      const spec = helper === 'path' && !nested && readsPath ? PATH_CHAIN : HELPERS[helper]!
      notes.push({
        kind: spec.kind,
        collection: key,
        subject: `${name} (s.${helper})`,
        message: nested ? `became \`${nestedSchema(spec)}\` inside the field` : spec.message,
        hint: spec.hint.replaceAll('FIELD', name)
      })
      if (spec.install) context.install.add(spec.install)
    }

    // The field is a helper, chained or not — `s.isodate().optional()`. One
    // that is build-time work rather than validation has nothing to declare.
    const root = uses.find(use => !use.nested)
    if (root) {
      if (root.helper === 'markdown' || root.helper === 'mdx') needsBody = true
      if (root.helper === 'raw') filled.push([name, 'ctx.body'])
      // The path is not in the frontmatter, so as a schema field it was
      // missing from every document, and the function in
      // `s.path().transform(p => p.replace('posts/', ''))` was called with
      // undefined and threw. Given the path, the chain does its work.
      if (root.helper === 'path') {
        const path = keepsIndex(value, context.s)
          ? "ctx.meta.filePath.replace(/\\.[^.]+$/, '')"
          : 'ctx.meta.path'
        if (!readsPath) {
          filled.push([name, path])
          continue
        }
        const chain = context.toZod(`z.string()${code}`)
        const parsed = /\basync\b/.test(chain) ? ['await ', 'parseAsync'] : ['', 'parse']
        filled.push([name, `${parsed[0]}${chain}.${parsed[1]}(${path})`])
        context.carry.push(value)
        continue
      }
      if (HELPERS[root.helper]!.schema === undefined) continue
    }
    // Plain zod, with any helpers inside it already replaced:
    // `s.string().max(99)` is `z.string().max(99)`.
    reportVeliteOnly(value, { collection: key, subject: name }, notes)
    plan.fields.push({ name, expression: context.toZod(code) })
    context.carry.push(value)
  }

  // velite's markdown/mdx helpers read the document body. contentmap injects
  // the body into `content`, so the schema has to declare it or the body is
  // simply not there to render.
  if (needsBody && !plan.fields.some(f => f.name === 'content')) {
    plan.fields.unshift({ name: 'content', expression: 'z.string()' })
  }
  if (filled.length > 0) {
    const last = filled.length - 1
    const isAsync = filled.some(([, code]) => code.startsWith('await '))
    plan.transform = [
      `${isAsync ? 'async ' : ''}(doc, ctx) => ({`,
      '    ...doc,',
      ...filled.map(
        ([name, code], i) =>
          `    ${propertyKey(name)}: ${reindent(code, '    ')}${i === last ? '' : ','}`
      ),
      '  })'
    ].join('\n')
  }
}

/** Whether a field is `s.path()` with a function further along that is handed the path. */
function readsItsPath(value: ts.Expression, s: string): boolean {
  let base: ts.Expression = value
  while (ts.isCallExpression(base) || ts.isPropertyAccessExpression(base)) {
    if (helperOf(base, s) === 'path') return isReadFurther(base)
    base = base.expression
  }
  return false
}

/** Whether a field is `s.path({ removeIndex: false })`, which leaves `/index` on the path. */
function keepsIndex(value: ts.Expression, s: string): boolean {
  return callsTo(value, 'path').some(call => {
    const options = helperOf(call, s) === 'path' ? objectOf(call.arguments[0]) : undefined
    return options !== undefined && booleanOf(prop(options, 'removeIndex')) === false
  })
}

interface ObjectSchema {
  /** Where its fields are, in order: the object's own, then what each `.extend()` adds. */
  shapes: ts.ObjectLiteralExpression[]
  /** Chained calls that go on the rebuilt object as written, such as `.passthrough()`. */
  kept: { method: string; arguments: readonly ts.Expression[] }[]
  /** Chained methods that were left behind, to be reported. */
  dropped: Set<string>
}

/** Methods that mean the same on the rebuilt object, wherever they were in the chain. */
const KEPT_METHODS = new Set(['describe', 'passthrough', 'strip'])
/** Methods whose work belongs elsewhere in contentmap. */
const DROPPED_METHODS = new Set(['refine', 'strict', 'superRefine', 'transform'])

/**
 * What `s.object({…}).extend({…}).transform(…)` is made of, inline or in a
 * const the schema names — `schema: postSchema` is as common.
 *
 * Read from the `s.object()` outwards. Taking the first object literal met
 * from the other end found the argument of `.extend()`, or the `{ message }`
 * of a `.refine()`, and gave that for the whole schema. Undefined for a chain
 * with anything else in it, which the caller carries over as it stands.
 */
function objectSchema(
  file: ts.SourceFile,
  node: ts.Expression | undefined,
  s: string,
  depth = 0
): ObjectSchema | undefined {
  const inner = unwrap(node)
  if (!inner || depth > 20) return undefined
  if (ts.isIdentifier(inner)) {
    return objectSchema(file, declarationOf(file, inner.text)?.initializer, s, depth + 1)
  }
  if (!ts.isCallExpression(inner) || !ts.isPropertyAccessExpression(inner.expression)) {
    return undefined
  }
  const { expression: target, name } = inner.expression
  const [argument] = inner.arguments

  if (ts.isIdentifier(target) && target.text === s) {
    const shape = name.text === 'object' ? objectOf(argument) : undefined
    return shape && { shapes: [shape], kept: [], dropped: new Set() }
  }

  const base = objectSchema(file, target, s, depth + 1)
  if (!base) return undefined
  if (name.text === 'extend') {
    const added = resolveObject(file, argument)
    return added && { ...base, shapes: [...base.shapes, added] }
  }
  if (name.text === 'merge') {
    const other = objectSchema(file, argument, s, depth + 1)
    if (!other || other.kept.length > 0 || other.dropped.size > 0) return undefined
    return { ...base, shapes: [...base.shapes, ...other.shapes] }
  }
  if (KEPT_METHODS.has(name.text)) {
    return { ...base, kept: [...base.kept, { method: name.text, arguments: inner.arguments }] }
  }
  if (DROPPED_METHODS.has(name.text)) {
    return { ...base, dropped: new Set([...base.dropped, name.text]) }
  }
  return undefined
}

/** `s.image()` -> 'image'; anything that is not a velite helper call -> undefined. */
function helperOf(node: ts.Node, s: string): string | undefined {
  if (!ts.isCallExpression(node)) return undefined
  const target = node.expression
  if (!ts.isPropertyAccessExpression(target)) return undefined
  if (!ts.isIdentifier(target.expression) || target.expression.text !== s) return undefined
  return Object.hasOwn(HELPERS, target.name.text) ? target.name.text : undefined
}

function nestedSchema(spec: Helper): string {
  return spec.nested ?? spec.schema ?? 'z.unknown()'
}

/**
 * What a helper call becomes where it stands.
 *
 * `s.isodate().transform(d => d.slice(0, 10))` was written for the ISO string
 * velite made of the date. Handed the `Date` that `s.isodate()` becomes
 * otherwise, `d.slice` is not a function and the build stops.
 */
function replacementOf(call: ts.CallExpression, s: string, isField: boolean): string {
  if (staysString(call, s)) return 'z.coerce.date().transform(date => date.toISOString())'
  const spec = HELPERS[helperOf(call, s)!]!
  return isField ? (spec.schema ?? '') : nestedSchema(spec)
}

function staysString(call: ts.CallExpression, s: string): boolean {
  return helperOf(call, s) === 'isodate' && isReadFurther(call)
}

/** Whether a function further along the chain is handed the value of `call`. */
function isReadFurther(call: ts.Expression): boolean {
  let current: ts.Node = call
  while (
    ts.isPropertyAccessExpression(current.parent) &&
    ts.isCallExpression(current.parent.parent) &&
    current.parent.parent.expression === current.parent
  ) {
    if (['pipe', 'refine', 'superRefine', 'transform'].includes(current.parent.name.text)) {
      return true
    }
    current = current.parent.parent
  }
  return false
}

interface HelperUse {
  helper: string
  /** Inside another schema — `s.array(s.image())` — rather than being the field itself. */
  nested: boolean
}

/**
 * The field's source with every velite helper call replaced by its zod
 * equivalent, in place.
 *
 * In place, so that whatever surrounds a helper survives: the chain after it
 * (`s.isodate().optional()` keeps `.optional()`) and the schema around it
 * (`s.array(s.image())` stays an array). Replacing the whole field dropped the
 * first, and renaming `s.` to `z.` without looking turned the second into
 * `z.image()`, which zod does not have, so the config threw on load.
 */
function replaceHelpers(value: ts.Expression, s: string): { code: string; uses: HelperUse[] } {
  // The call at the bottom of the field's own method chain, if it is a helper.
  let base: ts.Expression = value
  while (ts.isCallExpression(base) || ts.isPropertyAccessExpression(base)) {
    if (helperOf(base, s)) break
    base = base.expression
  }

  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    // A helper's own arguments go with it, so nothing inside one counts.
    if (helperOf(node, s)) calls.push(node as ts.CallExpression)
    else ts.forEachChild(node, visit)
  }
  visit(value)

  const start = value.getStart()
  let code = text(value)
  // From the end, so the earlier offsets stay valid.
  for (const call of [...calls].reverse()) {
    const replacement = replacementOf(call, s, call === base)
    code = code.slice(0, call.getStart() - start) + replacement + code.slice(call.getEnd() - start)
  }
  return {
    code,
    // One that comes out exactly as velite had it needs no mention.
    uses: calls
      .filter(call => !staysString(call, s))
      .map(call => ({ helper: helperOf(call, s)!, nested: call !== base }))
  }
}

function patternList(node: ts.Expression | undefined): string[] | undefined {
  if (!node || !ts.isArrayLiteralExpression(node)) return undefined
  const items = node.elements.map(e => stringOf(e)).filter((s): s is string => s !== undefined)
  return items.length === node.elements.length ? items : undefined
}
