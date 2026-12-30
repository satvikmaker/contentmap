import { posix } from 'node:path'
import {
  booleanOf,
  callsTo,
  declarationOf,
  elementsOf,
  entriesOf,
  parse,
  prop,
  resolveArray,
  resolveObject,
  short,
  stringOf,
  text,
  ts,
  unwrap
} from '../ts.ts'
import {
  spreadOptions,
  textDates,
  type CollectionPlan,
  type ConfigProp,
  type EmitPlan
} from '../emit.ts'
import { afterBuildValue, documentsOf, type HookSource } from '../hook.ts'
import type { Note } from '../types.ts'
import { isBoundWithin, topLevelBindings } from '../carry.ts'

/**
 * content-collections is the closest of the three.
 *
 * Both tools validate with a Standard Schema and both spell a collection
 * `{ name, directory, include, schema, transform }`, so most of this is
 * lifting text across rather than translating it. The differences that matter:
 * collections are an array there and an object here, and the transform context
 * exposes a different set of helpers.
 */
export function migrateContentCollections(file: ts.SourceFile): EmitPlan {
  const notes: Note[] = []
  const collections: CollectionPlan[] = []
  const carry: ts.Node[] = []
  const hooks: HookSource[] = []

  const configCall = callsTo(file, 'defineConfig')[0]
  const configObject = configCall ? resolveObject(file, configCall.arguments[0]) : undefined

  notes.push(...spreadOptions(file, configObject))

  // `content` is current; `collections` is deprecated but still everywhere.
  const listExpr =
    (configObject && prop(configObject, 'content')) ??
    (configObject && prop(configObject, 'collections'))

  const elements: ts.Expression[] = []
  const array = resolveArray(file, listExpr)
  if (array) {
    const unfollowed = (node: ts.Node): void => {
      notes.push({
        kind: 'manual',
        subject: 'collections',
        message: `\`${short(node)}\` could not be followed, so the collections it adds were not migrated`,
        hint: 'Add them to the generated config by hand.'
      })
    }
    elements.push(...elementsOf(file, array, unfollowed))
  } else {
    // No config call found, or it referenced something we cannot follow: fall
    // back to every defineCollection in the file, which is what the user meant.
    for (const call of [
      ...callsTo(file, 'defineCollection'),
      ...callsTo(file, 'defineSingleton')
    ]) {
      elements.push(call)
    }
  }

  for (const element of elements) {
    const object = resolveObject(file, element)
    if (!object) {
      notes.push({
        kind: 'manual',
        subject: text(element),
        message: 'could not be followed to a collection definition',
        hint: 'Add it to the generated config by hand.'
      })
      continue
    }

    const name = stringOf(prop(object, 'name')) ?? 'collection'
    const key = ts.isIdentifier(element) ? element.text : name
    const single = isSingleton(file, element)

    notes.push(...spreadOptions(file, object, key))
    const plan: CollectionPlan = { key, name, fields: [] }
    // `directory: `${CONTENT}/posts`` is as usual as a plain string, and was
    // left out without a word: the build stopped on a collection with no
    // directory, or built the files `exclude` was there to keep out.
    for (const option of ['directory', 'include', 'exclude'] as const) {
      const expr = prop(object, option)
      if (!expr) continue
      const literal = option === 'directory' ? stringOf(expr) : literalOrList(expr)
      Object.assign(plan, { [option]: literal ?? { code: text(expr) } })
      carry.push(expr)
    }
    const parserExpr = prop(object, 'parser')
    const parser = stringOf(parserExpr)
    if (parser !== undefined) plan.parser = parser
    else if (parserExpr) {
      notes.push({
        kind: 'manual',
        collection: key,
        subject: 'parser',
        message: `\`${short(parserExpr)}\` was not carried over, so its files are read by their extension`,
        hint:
          'Write it with `defineParser` from contentmap: `{ name, extensions, hasBody, parse }`, where ' +
          '`parse({ content, path })` returns `{ data, body }`. content-collections passed it the text alone ' +
          'and took the data, with the body in `data.content`.'
      })
    }
    const typeNameExpr = prop(object, 'typeName')
    const typeName = stringOf(typeNameExpr)
    if (typeName !== undefined) plan.typeName = typeName
    else if (typeNameExpr) {
      notes.push({
        kind: 'review',
        collection: key,
        subject: 'typeName',
        message: `is computed (\`${short(typeNameExpr)}\`), so the type is named after the collection instead`,
        hint: 'Set `typeName` to the string it evaluates to if your code imports the type.'
      })
    }
    if (single) singleton(plan, object, notes, carry)

    const schema = prop(object, 'schema')
    if (schema) {
      // Older content-collections took a function handed zod, returning the
      // shape. Copied as written it was a function where contentmap needs a
      // schema: the build failed, and the report said nothing was wrong.
      //
      // That form is from before 0.12, where the frontmatter parser (the
      // default) also put the body in `content` whether the schema named it
      // or not. contentmap passes only what the schema declares, so
      // without `content` a transform reading `doc.content` threw.
      // A parser of one's own says for itself, with `hasContent`.
      const custom = parser === undefined ? resolveObject(file, parserExpr) : undefined
      const implicitContent =
        !parserExpr ||
        parser === 'frontmatter' ||
        (custom !== undefined && booleanOf(prop(custom, 'hasContent')) === true)
      const lifted = functionSchema(schema, implicitContent)
      plan.schema = lifted?.code ?? text(schema)
      carry.push(schema)
      // A schema that is one already is lifted as it stands, `content` or
      // not, and content-collections still adds the body to it, with a
      // deprecation warning. Every page reading `post.content` goes blank.
      if (lifted === undefined && implicitContent && leavesOutContent(file, schema)) {
        notes.push({
          kind: 'manual',
          collection: key,
          subject: 'schema',
          message:
            'does not declare `content`, which content-collections put on every document anyway; contentmap does not',
          hint:
            'Add `content: z.string()` to it if the transform or your pages read the body from ' +
            '`content`. In a transform it is also `ctx.body`.'
        })
      }
      if (lifted !== undefined) {
        notes.push({
          kind: 'review',
          collection: key,
          subject: 'schema',
          message:
            'was a function returning the shape; contentmap takes the schema itself, so it became a `z.object()`' +
            (lifted.addedContent
              ? ', with the `content` field content-collections added to it'
              : ''),
          hint:
            'The `z` in it is now the zod this config imports.' +
            (lifted.addedContent
              ? ' content-collections before 0.12 gave every document its body as `content` without the ' +
                'schema naming it; contentmap needs it declared, so `content: z.string()` was added.'
              : '')
        })
      }
    }

    const transform = prop(object, 'transform')
    if (transform) {
      carry.push(transform)
      // The calls whose meaning changed, rewritten first; what follows reads
      // the rewritten function as if it had been written that way.
      const adapted = adaptContext(file, transform)
      const node = adapted.changes.length > 0 ? reparse(adapted.source) : transform
      for (const message of adapted.manual) {
        notes.push({
          kind: 'manual',
          collection: key,
          subject: 'transform',
          message,
          hint: "contentmap's `documents()` returns a promise. Make that function async and await it."
        })
      }
      if (adapted.changes.some(change => change !== 'meta')) {
        notes.push({
          kind: 'review',
          collection: key,
          subject: 'transform',
          message: `rewritten where contentmap's context behaves differently: ${adapted.changes
            .filter(change => change !== 'meta')
            .map(change => CONTEXT_CHANGES[change])
            .join('; ')}`,
          hint: "contentmap's `documents()` returns a promise, and its `cache(input, fn)` calls `fn` with no arguments."
        })
      }
      const original = text(node)
      // content-collections hands `_meta` to the transform on the document.
      // contentmap validates first and passes only the schema's own output, so
      // `_meta` lives on the context. Same field names, different owner — and
      // left alone it reads as undefined at runtime rather than failing loudly.
      // Whatever the transform calls its context, `_meta` has to move onto
      // that name — spelling it `ctx` regardless emitted a reference to a
      // parameter the function never declared.
      //
      // Only the document's own: `documents(authors).find(a => a._meta.path
      // === doc.author)` reads another document's `_meta`, which contentmap's
      // documents() still carry. Rewriting every `x._meta` turned that into
      // the current document's path and matched nothing.
      //
      // Everything from here reads `node`, the rewritten function when there
      // is one. Offsets taken from the original were spliced into the
      // rewritten text, which garbled it: `(doc, { documents })` came out as
      // `(doc, { doc, metauments })`.
      const own = ownMeta(node)
      const uses = own !== undefined && original.search(own) !== -1
      const context = contextFor(node)
      const declared = uses ? context.declare(original) : original
      // A method is not a value. `transform(doc) { … }` is as valid a way to
      // write one as `transform: doc => …`, and emitted as written it produced
      // `transform: transform(doc) { … }` — a config that did not parse.
      // Applied after `declare`, whose offsets all sit past the method name.
      const asValue = methodAsFunction(node, declared)
      // `md` there and `.md` here, so the dot comes off where the value is read.
      const rewritten = uses
        ? asValue
            .replace(
              new RegExp(`${own.source}\\.extension\\b`, 'g'),
              `${context.expression}.extension.slice(1)`
            )
            .replace(own, context.expression)
        : asValue
      plan.transform = rewritten
      if (rewritten !== original || adapted.changes.includes('meta')) {
        notes.push({
          kind: 'review',
          collection: key,
          subject: 'transform',
          message: '`_meta` was moved from the document onto the context',
          hint:
            'The field names are identical, and so are the values but for two: `extension` has its dot ' +
            "here (`.md`, not `md`), and the `path` of an `index` file at the top of the directory is `''`, " +
            "not `'index'`."
        })
      }
      // A transform written elsewhere and named here is carried over as it
      // was, and nothing rewrites the inside of it. Left unsaid, `_meta` reads
      // as undefined on the first build, from code that looks untouched
      // because it is.
      if (!uses && context.opaque && readsMeta(file, transform)) {
        notes.push({
          kind: 'manual',
          collection: key,
          subject: 'transform',
          message: `\`${short(transform)}\` reads \`_meta\`, and it is declared outside the config`,
          hint:
            'It was carried over unchanged. contentmap puts those fields on the transform context, ' +
            'so `doc._meta.path` becomes `ctx.meta.path` where that function is written.'
        })
      }
      // Only a function written here is rewritten. One named here and
      // declared elsewhere is carried over as it was, so saying its calls were
      // rewritten sent the user to the first build to find `.find is not a
      // function`.
      const written = functionLike(transform) !== undefined
      notes.push({
        kind: 'manual',
        collection: key,
        subject: 'transform',
        message: written
          ? 'carried over, but the context object is not the same'
          : `\`${short(transform)}\` is declared outside the config and was carried over unchanged, but the context object is not the same`,
        hint:
          'content-collections passes `{ documents, collection, cache, skip }`. contentmap passes ' +
          "the document's `meta` and `body`, `documents()`, `siblings()`, `cache()` and `skip()`, " +
          'renderers such as `markdown()` and `image()`, and more. Two of those behave differently' +
          (written
            ? ', and the calls written in the transform were rewritten for them: '
            : '. Nothing inside that function was rewritten, so change its calls by hand: ') +
          '`documents()` returns a promise, and `cache(input, fn)` calls `fn` with no arguments. ' +
          '`collection.documents()` has no direct equivalent; `siblings()` is the other documents ' +
          'in this collection, as validated.'
      })
    }

    // onSuccess ran once the collection was written, handed its documents.
    // afterBuild runs once everything is written, so each one becomes a hook
    // handed the same collection.
    const onSuccess = prop(object, 'onSuccess')
    if (onSuccess) {
      carry.push(onSuccess)
      hooks.push({
        fn: onSuccess,
        comment: `the ${key} ${single ? 'document' : 'documents'} content-collections passed to onSuccess`,
        argument: (names, ctx) => documentsOf({ key, single }, names, ctx)
      })
      notes.push({
        kind: 'review',
        collection: key,
        subject: 'onSuccess',
        message: `became an \`afterBuild\` hook, called with this collection's ${single ? 'document' : 'documents'}`,
        hint: 'It now runs once every collection is written, rather than just this one.'
      })
    }

    collections.push(plan)
  }

  const dates = textDates(file, 'content-collections')
  if (dates) notes.push(dates)

  if (configObject && prop(configObject, 'cache')) {
    notes.push({
      kind: 'review',
      subject: 'cache',
      message: 'dropped — contentmap always caches transforms on disk, keyed by content digest',
      hint: 'Nothing to configure. `--cache-dir` moves where it lives.'
    })
  }
  if (configObject && prop(configObject, 'hooks')) {
    notes.push({
      kind: 'unsupported',
      subject: 'hooks',
      message: 'contentmap has no global build hooks',
      hint: 'Wrap `contentmap build` in your own script.'
    })
  }

  const configProps: ConfigProp[] = []
  if (hooks.length > 0) {
    configProps.push(names => `afterBuild: ${afterBuildValue(hooks, names)}`)
  }

  return {
    imports: [
      { module: 'contentmap', names: ['defineCollection', 'defineConfig'] },
      { module: 'zod', names: ['z'] }
    ],
    collections,
    configProps,
    notes,
    carry
  }
}

/**
 * How `<doc>._meta` should be spelled in this transform, and what its parameter
 * list needs so that spelling resolves.
 *
 * Three shapes, because real configs use all three. A transform that names its
 * context — `(doc, context) => …` — has to keep that name: writing `ctx`
 * regardless produced a config referencing a parameter that was never
 * declared. One that takes no context needs one added. One that destructures
 * it — `(doc, { documents }) => …` — has no name to use at all, so `meta` is
 * pulled out of the pattern alongside whatever was already there.
 *
 * `declare` is applied to the ORIGINAL source, before `_meta` is replaced, so
 * the offsets it splices at are the ones the AST reported.
 */
/**
 * Does the function this expression names read `_meta` where it is declared?
 *
 * Only asked about a transform whose parameter list cannot be read from the
 * config — `transform: build`. Both spellings of a top-level function count,
 * because either one is carried over verbatim.
 */
function readsMeta(file: ts.SourceFile, node: ts.Expression): boolean {
  if (!ts.isIdentifier(node)) return false
  const name = node.text
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
      return /\b\w+\._meta\b/.test(text(statement))
    }
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
        return /\b\w+\._meta\b/.test(text(declaration))
      }
    }
  }
  return false
}

const CONTEXT_CHANGES: Record<string, string> = {
  documents: '`documents()` is awaited',
  cache: "`cache()`'s function is handed its input itself"
}

/**
 * `<doc>._meta`, for the names the transform's document goes by: its first
 * parameter, or the rest of it when that parameter is destructured
 * (`({ content, ...doc }) => doc._meta`). Undefined when it has neither.
 */
function ownMeta(node: ts.Expression): RegExp | undefined {
  const names = documentNames(functionLike(node)?.parameters[0])
  if (names.length === 0) return undefined
  return new RegExp(
    `(?<![\\w$.])(?:${names.map(n => n.replace(/\$/g, '\\$')).join('|')})\\._meta\\b`,
    'g'
  )
}

/** What a transform calls its document, whole or as the rest of a pattern. */
function documentNames(first: ts.ParameterDeclaration | undefined): string[] {
  if (!first) return []
  if (ts.isIdentifier(first.name)) return [first.name.text]
  if (!ts.isObjectBindingPattern(first.name)) return []
  const rest = first.name.elements.find(element => element.dotDotDotToken)
  return rest && ts.isIdentifier(rest.name) ? [rest.name.text] : []
}

/**
 * Whether a function, or one it calls, reads `_meta`. One in another file of
 * the project may: that file is not read.
 */
function mayReadMeta(
  file: ts.SourceFile,
  callee: ts.Expression,
  seen = new Set<ts.Node>()
): boolean {
  if (!ts.isIdentifier(callee)) return false
  const binding = topLevelBindings(file).get(callee.text)
  if (!binding || seen.has(binding.statement)) return false
  if (binding.kind === 'import') return /^(?:\.|[@~]\/|#)/.test(binding.module)
  seen.add(binding.statement)
  let reads = /\b_meta\b/.test(text(binding.statement))
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) reads ||= mayReadMeta(file, node.expression, seen)
    if (!reads) ts.forEachChild(node, visit)
  }
  visit(binding.statement)
  return reads
}

/** A transform's source, rewritten, back as a node to read. */
function reparse(source: string): ts.Expression {
  const statement = parse(`(${source})`).statements[0]
  let node = (statement as ts.ExpressionStatement).expression
  while (ts.isParenthesizedExpression(node)) node = node.expression
  return node
}

interface Adapted {
  /** The transform as a function expression, with the rewrites applied. */
  source: string
  /** Which rewrites were made: 'meta', 'documents' or 'cache'. */
  changes: string[]
  /** Calls that could not be rewritten, as report messages. */
  manual: string[]
}

/**
 * A content-collections transform, rewritten where contentmap's context
 * means something different by the same call.
 *
 * Four of them, each of which broke at runtime rather than at load:
 *
 * - `({ _meta, ...doc }) => …` takes `_meta` off the document. contentmap's
 *   document is the schema's output, so it was undefined. It is taken from
 *   the context instead, as `{ meta: _meta }`.
 * - `context.documents(x)` is synchronous there and a promise here, so
 *   `.find()` on it was not a function. Each call is awaited, and the
 *   transform made async when it was not.
 * - `context.cache(input, fn)` hands `input` to `fn` there; here `fn` is
 *   called with nothing. The input is handed over in the code itself.
 * - `slugOf(doc)`, where `slugOf` reads `doc._meta`. The document is handed
 *   over with a `_meta`, which then moves to the context like any other.
 *
 * The edits are made on the original text, at offsets the AST reported, so
 * nothing is guessed from the shape of the source.
 */
function adaptContext(file: ts.SourceFile, node: ts.Expression): Adapted {
  const original = text(node)
  const fn = functionLike(node)
  const unchanged: Adapted = { source: original, changes: [], manual: [] }
  if (!fn?.body) return unchanged

  const base = node.getStart()
  const start = (n: ts.Node): number => n.getStart() - base
  const end = (n: ts.Node): number => n.getEnd() - base
  const edits: Array<{ start: number; end: number; text: string }> = []
  const changes = new Set<string>()
  const manual: string[] = []
  let needsAsync = false

  const [first, second] = fn.parameters
  const context = second && ts.isIdentifier(second.name) ? second.name.text : undefined
  // `(doc, { documents, cache: memo })`: the names its members go by.
  const bound = new Map<string, string>()
  if (second && ts.isObjectBindingPattern(second.name)) {
    for (const element of second.name.elements) {
      if (ts.isIdentifier(element.name))
        bound.set(element.name.text, (element.propertyName ?? element.name).getText())
    }
  }
  const memberOf = (call: ts.CallExpression): string | undefined => {
    const callee = call.expression
    if (ts.isIdentifier(callee)) return bound.get(callee.text)
    if (context !== undefined && ts.isPropertyAccessExpression(callee)) {
      if (ts.isIdentifier(callee.expression) && callee.expression.text === context)
        return callee.name.text
    }
    return undefined
  }

  // `_meta` destructured off the document.
  if (first && ts.isObjectBindingPattern(first.name)) {
    const elements = first.name.elements
    const index = elements.findIndex(
      element =>
        !element.dotDotDotToken &&
        !element.initializer &&
        (element.propertyName ?? element.name).getText() === '_meta'
    )
    const element = elements[index]
    if (element) {
      const local = element.name
      const binding =
        ts.isIdentifier(local) && local.text === 'meta' ? 'meta' : `meta: ${local.getText()}`
      let placed = true
      if (!second) {
        edits.push({ start: end(first), end: end(first), text: `, { ${binding} }` })
      } else if (ts.isObjectBindingPattern(second.name)) {
        const head = second.name.elements[0]
        // At the front: a rest element has to stay last.
        edits.push(
          head
            ? { start: start(head), end: start(head), text: `${binding}, ` }
            : { start: start(second.name), end: end(second.name), text: `{ ${binding} }` }
        )
      } else if (context !== undefined && ts.isIdentifier(local)) {
        for (const reference of referencesTo(fn.body, local.text)) {
          const shorthand = ts.isShorthandPropertyAssignment(reference.parent)
          edits.push({
            start: start(reference),
            end: end(reference),
            text: shorthand ? `${local.text}: ${context}.meta` : `${context}.meta`
          })
        }
      } else {
        placed = false
      }
      if (placed) {
        const next = elements[index + 1]
        const previous = elements[index - 1]
        if (next) edits.push({ start: start(element), end: start(next), text: '' })
        else if (previous) edits.push({ start: end(previous), end: end(element), text: '' })
        else edits.push({ start: start(first.name), end: end(first.name), text: '{}' })
        changes.add('meta')
      } else {
        manual.push(
          '`_meta` is destructured from the document, which contentmap does not put it on'
        )
      }
    }
  }

  for (const name of documentNames(first)) {
    for (const reference of referencesTo(fn.body, name)) {
      const call = reference.parent
      if (!ts.isCallExpression(call) || call.expression === reference) continue
      if (isBoundWithin(reference, fn.body) || !mayReadMeta(file, call.expression)) continue
      edits.push({
        start: start(reference),
        end: end(reference),
        text: `{ ...${name}, _meta: ${name}._meta }`
      })
      changes.add('meta')
    }
  }

  const visit = (child: ts.Node): void => {
    if (ts.isCallExpression(child)) {
      const member = memberOf(child)
      if (member === 'documents' && !isAwaited(child)) {
        const enclosing = enclosingFunction(child, fn)
        if (enclosing === fn || isAsync(enclosing)) {
          edits.push({ start: start(child), end: end(child), text: `(await ${text(child)})` })
          if (enclosing === fn) needsAsync = true
          changes.add('documents')
        } else {
          manual.push(
            `\`${short(child)}\` is inside a function that is not async, and returns a promise in contentmap`
          )
        }
        // The arguments are a collection; nothing inside needs rewriting.
        return
      }
      if (member === 'cache') {
        const [input, compute] = child.arguments
        if (input && compute) {
          const literal = functionLike(compute)
          if (!literal) {
            const callee =
              ts.isIdentifier(compute) || ts.isPropertyAccessExpression(compute)
                ? text(compute)
                : `(${text(compute)})`
            edits.push({
              start: start(compute),
              end: end(compute),
              text: `() => ${callee}(${text(input)})`
            })
            changes.add('cache')
            visit(input)
            return
          }
          // Called with the input, inside a function that takes none. A
          // default parameter, `(content = content) =>`, read the parameter
          // itself whenever it had the input's name, which is the usual way
          // to write it: "Cannot access 'content' before initialization".
          // Two insertions around the function, so the calls inside it are
          // still rewritten where they are.
          if (literal.parameters.length > 0) {
            edits.push({ start: start(compute), end: start(compute), text: '() => (' })
            edits.push({ start: end(compute), end: end(compute), text: `)(${text(input)})` })
            changes.add('cache')
          }
        }
      }
    }
    ts.forEachChild(child, visit)
  }
  visit(fn.body)

  if (edits.length === 0) return { ...unchanged, manual }
  let source = original
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, edit.start) + edit.text + source.slice(edit.end)
  }
  source = methodAsFunction(node, source)
  if (needsAsync && !isAsync(fn)) source = `async ${source}`
  return { source, changes: [...changes], manual }
}

/** Uses of `name` as a value: not a property name, a key, or a declaration of its own. */
function referencesTo(node: ts.Node, name: string): ts.Identifier[] {
  const found: ts.Identifier[] = []
  const visit = (child: ts.Node): void => {
    if (ts.isIdentifier(child) && child.text === name) {
      const parent = child.parent
      const isName =
        (ts.isPropertyAccessExpression(parent) && parent.name === child) ||
        (ts.isPropertyAssignment(parent) && parent.name === child) ||
        (ts.isBindingElement(parent) && (parent.name === child || parent.propertyName === child)) ||
        (ts.isVariableDeclaration(parent) && parent.name === child) ||
        (ts.isParameter(parent) && parent.name === child)
      if (!isName) found.push(child)
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function isAwaited(node: ts.Node): boolean {
  let parent = node.parent
  while (ts.isParenthesizedExpression(parent)) parent = parent.parent
  return ts.isAwaitExpression(parent)
}

function isAsync(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false)
  )
}

/** The innermost function `node` is written in, stopping at `outer`. */
function enclosingFunction(node: ts.Node, outer: ts.Node): ts.Node {
  let current = node.parent
  while (current !== outer && !ts.isFunctionLike(current)) current = current.parent
  return current
}

interface ContextUse {
  /** What `<doc>._meta` becomes. */
  expression: string
  /** Adjust the parameter list so that expression resolves. */
  declare(source: string): string
  /** True when the parameter list cannot be read — a function named elsewhere. */
  opaque?: boolean
}

/**
 * The function literal this expression is, in any of the three spellings a
 * transform is written in.
 *
 * A method is included because `prop()` hands one back: `transform(doc) { … }`
 * and `transform: doc => …` mean the same thing to content-collections, so
 * they have to mean the same thing here.
 */
function functionLike(
  node: ts.Expression
): ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration | undefined {
  const inner = node as unknown as ts.Node
  if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) return inner
  if (ts.isMethodDeclaration(inner)) return inner
  return undefined
}

/**
 * Rewrite a method's head so it can be a property's value.
 *
 * Only the head: everything from the parameter list onwards is the text handed
 * in, which by this point may already have a context parameter added to it.
 */
function methodAsFunction(node: ts.Expression, source: string): string {
  const inner = node as unknown as ts.Node
  if (!ts.isMethodDeclaration(inner)) return source
  const isAsync = inner.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false
  return `${isAsync ? 'async ' : ''}function ${source.slice(inner.name.getEnd() - inner.getStart())}`
}

function contextFor(node: ts.Expression): ContextUse {
  const plain = (expression: string): ContextUse => ({ expression, declare: source => source })
  const fn = functionLike(node)
  if (!fn) {
    return { ...plain('ctx.meta'), opaque: true }
  }

  const second = fn.parameters[1]
  if (second && ts.isIdentifier(second.name)) return plain(`${second.name.text}.meta`)

  if (second && ts.isObjectBindingPattern(second.name)) {
    const pattern = second.name
    // Already destructured, under its own name or a renamed one.
    const bound = pattern.elements.find(
      element => (element.propertyName ?? element.name).getText() === 'meta'
    )
    if (bound && ts.isIdentifier(bound.name)) return plain(bound.name.text)
    if (bound) return { ...plain('ctx.meta'), opaque: true }

    const last = pattern.elements[pattern.elements.length - 1]
    // Before the closing brace when the pattern is empty, after the last
    // binding otherwise — both measured from the start of the function so the
    // offset lands in the same place in the text being spliced.
    const at = (last ? last.getEnd() : pattern.getStart() + 1) - fn.getStart()
    return {
      expression: 'meta',
      // A populated pattern already has its closing space; an empty one has
      // nothing between the braces and needs both.
      declare: source => `${source.slice(0, at)}${last ? ', meta' : ' meta '}${source.slice(at)}`
    }
  }

  if (second) return { ...plain('ctx.meta'), opaque: true }

  // No context at all, which is how most of these are written: the context is
  // rarely needed until `_meta` moves onto it.
  const first = fn.parameters[0]
  // `({ content, ...post }) => … post._meta …` keeps its pattern. Named `doc`
  // like a function with no parameter at all, it lost `content` and `post`.
  const name = !first ? 'doc' : ts.isIdentifier(first.name) ? first.name.text : first.getText()
  return {
    expression: 'ctx.meta',
    declare: source => {
      if (!ts.isArrowFunction(fn)) {
        // Both parameters are written out, even when the source declared
        // none: a bare `ctx` would land in the first position and be handed
        // the document.
        const open = fn.parameters.pos - fn.getStart()
        const close = (first ? first.getEnd() : fn.parameters.end) - fn.getStart()
        return `${source.slice(0, open)}${name}, ctx${source.slice(close)}`
      }
      // Everything before the arrow is `async?` plus the parameter list, so
      // replacing that span rewrites both forms — `doc =>` and `(doc) =>` —
      // without having to work out whether parentheses were there.
      const head = source.slice(0, fn.equalsGreaterThanToken.getStart() - fn.getStart())
      const isAsync = /\basync\b/.test(head)
      return `${isAsync ? 'async ' : ''}(${name}, ctx) ${source.slice(head.length)}`
    }
  }
}

/**
 * The schema a function-form `schema` describes: `(z) => ({ … })` becomes
 * `z.object({ … })`.
 *
 * The shape is lifted out when there is one to lift — an arrow returning an
 * object literal — with the parameter renamed to `z` if it was called
 * something else. Anything else, a block body or a named function, is called
 * as written with zod, which is exactly what content-collections did with it.
 */
function functionSchema(
  node: ts.Expression,
  implicitContent: boolean
): { code: string; addedContent: boolean } | undefined {
  const fn = functionLike(node)
  if (!fn) return undefined
  const first = fn.parameters[0]
  const param = first && ts.isIdentifier(first.name) ? first.name.text : undefined
  if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body) && param !== undefined) {
    let body: ts.Expression = fn.body
    while (ts.isParenthesizedExpression(body)) body = body.expression
    if (ts.isObjectLiteralExpression(body)) {
      const shape = renamed(body, param, 'z')
      if (shape !== undefined) {
        const add = implicitContent && !declaresContent(body)
        return { code: `z.object(${add ? withContent(shape, body) : shape})`, addedContent: add }
      }
    }
  }
  const called = `(${methodAsFunction(node, text(node))})(z)`
  // First, so a `content` the function returns still wins.
  return implicitContent
    ? { code: `z.object({ content: z.string(), ...${called} })`, addedContent: true }
    : { code: `z.object(${called})`, addedContent: false }
}

/**
 * Whether a schema is an object, spelled where it can be read, with no
 * `content` in it.
 *
 * Only `x.object({ … })` and what is chained on it, for the libraries that
 * drop a field the schema does not name. One that cannot be read all the way
 * down, or that lets other fields through, may well have it.
 */
function leavesOutContent(
  file: ts.SourceFile,
  node: ts.Expression | undefined,
  depth = 0
): boolean {
  const inner = unwrap(node)
  if (!inner || depth > 20) return false
  if (ts.isIdentifier(inner)) {
    return leavesOutContent(file, declarationOf(file, inner.text)?.initializer, depth + 1)
  }
  if (!ts.isCallExpression(inner) || !ts.isPropertyAccessExpression(inner.expression)) return false
  const { expression: target, name } = inner.expression
  const lacks = (shape: ts.ObjectLiteralExpression | undefined): boolean => {
    if (!shape) return false
    let followed = true
    const entries = entriesOf(file, shape, () => (followed = false))
    return followed && !entries.some(entry => entry.name === 'content')
  }
  if (ts.isIdentifier(target) && declarationOf(file, target.text) === undefined) {
    return name.text === 'object' && lacks(resolveObject(file, inner.arguments[0]))
  }
  if (!leavesOutContent(file, target, depth + 1)) return false
  if (name.text === 'extend') return lacks(resolveObject(file, inner.arguments[0]))
  if (name.text === 'merge') return leavesOutContent(file, inner.arguments[0], depth + 1)
  return ['describe', 'omit', 'partial', 'pick', 'refine', 'strip', 'superRefine'].includes(
    name.text
  )
}

function declaresContent(shape: ts.ObjectLiteralExpression): boolean {
  return shape.properties.some(
    property =>
      property.name !== undefined &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === 'content'
  )
}

/** `{ title: … }` as `{ content: z.string(), title: … }`, laid out as written. */
function withContent(shape: string, body: ts.ObjectLiteralExpression): string {
  if (body.properties.length === 0) return '{ content: z.string() }'
  const indent = /^\{\n([ \t]*)/.exec(shape)?.[1]
  if (indent !== undefined) return `{\n${indent}content: z.string(),${shape.slice(1)}`
  return `{ content: z.string(), ${shape.slice(1).trimStart()}`
}

/**
 * `node`'s source with every reference to `from` spelled `to`.
 *
 * Undefined when that is not a plain rename: the code already uses `to` for
 * something, or `from` appears as a shorthand property, where renaming the
 * reference would rename the key with it.
 */
function renamed(node: ts.Node, from: string, to: string): string | undefined {
  if (from === to) return text(node)
  const spots: ts.Identifier[] = []
  let clash = false
  const visit = (child: ts.Node): void => {
    if (ts.isIdentifier(child)) {
      const parent = child.parent
      const isKey =
        (ts.isPropertyAccessExpression(parent) && parent.name === child) ||
        (ts.isPropertyAssignment(parent) && parent.name === child)
      if (ts.isShorthandPropertyAssignment(parent) && child.text === from) clash = true
      else if (!isKey && child.text === from) spots.push(child)
      else if (!isKey && child.text === to) clash = true
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  if (clash) return undefined
  const start = node.getStart()
  let code = text(node)
  for (const spot of spots.reverse()) {
    code = code.slice(0, spot.getStart() - start) + to + code.slice(spot.getEnd() - start)
  }
  return code
}

/**
 * A singleton names its one file, `filePath`, where a collection has a
 * directory and a pattern. contentmap has only the second form, and the
 * config was refused without it.
 */
function singleton(
  plan: CollectionPlan,
  object: ts.ObjectLiteralExpression,
  notes: Note[],
  carry: ts.Node[]
): void {
  plan.single = true
  const filePath = prop(object, 'filePath')
  if (filePath) {
    const path = stringOf(filePath)
    plan.directory = path === undefined ? '.' : posix.dirname(posix.normalize(path))
    plan.include = path === undefined ? { code: text(filePath) } : posix.basename(path)
    carry.push(filePath)
  }
  const optional = prop(object, 'optional')
  if (optional && booleanOf(optional) !== false) {
    notes.push({
      kind: 'manual',
      collection: plan.key,
      subject: 'optional',
      message: 'has no equivalent: a `single` collection fails the build when its file is missing',
      hint: 'If the file can be missing, remove `single: true` and read the first document, if any.'
    })
  }
}

/** `defineSingleton(...)` means one document, which contentmap spells `single`. */
function isSingleton(file: ts.SourceFile, element: ts.Expression): boolean {
  const call = ts.isCallExpression(element)
    ? element
    : ts.isIdentifier(element)
      ? initializerCall(file, element.text)
      : undefined
  const target = call?.expression
  return target !== undefined && ts.isIdentifier(target) && target.text === 'defineSingleton'
}

function initializerCall(file: ts.SourceFile, name: string): ts.CallExpression | undefined {
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== name) continue
      if (decl.initializer && ts.isCallExpression(decl.initializer)) return decl.initializer
    }
  }
  return undefined
}

function literalOrList(node: ts.Expression | undefined): string | string[] | undefined {
  const single = stringOf(node)
  if (single !== undefined) return single
  if (node && ts.isArrayLiteralExpression(node)) {
    const items = node.elements.map(e => stringOf(e)).filter((s): s is string => s !== undefined)
    if (items.length === node.elements.length) return items
  }
  return undefined
}
