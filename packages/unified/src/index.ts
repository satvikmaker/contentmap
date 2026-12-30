import rehypeSlug from 'rehype-slug'
import rehypeStringify from 'rehype-stringify'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified, type Plugin } from 'unified'
import type { Renderer, RenderInput } from 'contentmap'

/**
 * A plugin, or a plugin with its options.
 *
 * `[plugin, options]` is how every remark/rehype config in the ecosystem
 * configures a plugin, so it has to be accepted here too.
 *
 * `Plugin<any[], any, any>`, as unified's own `Pluggable` spells it, rather
 * than the bare `Plugin`: that one's transformer takes any `Node`, and a
 * published rehype plugin's takes a hast `Root`, so every typed rehype plugin
 * was rejected.
 */
export type UnifiedPlugin =
  Plugin<any[], any, any> | readonly [Plugin<any[], any, any>, ...unknown[]]

export interface UnifiedOptions {
  /** GitHub Flavored Markdown. Default true. */
  gfm?: boolean
  /** Add an `id` to every heading. Default true. */
  headingIds?: boolean
  /**
   * Pass raw HTML in the source through to the output.
   *
   * Off by default: `rehype-raw` pulls in parse5 for roughly +10 packages and
   * +2 MB, which most content does not need, and passing arbitrary HTML through
   * is a decision worth making explicitly.
   */
  allowDangerousHtml?: boolean
  remarkPlugins?: readonly UnifiedPlugin[]
  rehypePlugins?: readonly UnifiedPlugin[]
}

/**
 * The remark/rehype renderer.
 *
 * Measurably the slowest option — roughly 100x marked on the same document —
 * but it is the only one with the plugin ecosystem, which for many projects is
 * the deciding factor.
 */
export function unifiedRenderer(options: UnifiedOptions = {}): Renderer {
  // Built once, lazily: assembling the processor is the expensive part, and a
  // frozen unified pipeline is safe to reuse across documents.
  let pipeline: Promise<Processor> | undefined
  // One per options object a transform passes, so a constant reused across
  // documents builds once. With the options it was built from, since the
  // object may have been changed since.
  const perCall = new WeakMap<object, { processor: Promise<Processor>; from: UnifiedOptions }>()

  return {
    name: 'unified',
    /**
     * `callOptions` is what a transform passes as `ctx.markdown({ renderer })`:
     * `unifiedRenderer()` options for this call, over the configured ones, as
     * `ctx.mdx(options)` does for MDX.
     */
    async toHtml(input: RenderInput, callOptions?: unknown): Promise<string> {
      let processor: Promise<Processor>
      if (callOptions === undefined) {
        pipeline ??= build(options)
        processor = pipeline
      } else {
        const call = perCallOptions(callOptions)
        const from = { ...options, ...call }
        let known = perCall.get(call)
        if (!known || !same(known.from, from)) {
          known = { processor: build(from), from }
          perCall.set(call, known)
        }
        processor = known.processor
      }
      const file = await (await processor).process({ value: input.body, path: input.path })
      return String(file)
    }
  }
}

type Processor = { process(file: { value: string; path: string }): Promise<unknown> }

async function build(options: UnifiedOptions): Promise<Processor> {
  // `use(x)` reads a bare array as a list of pluggables, so a
  // `[plugin, options]` tuple has to be spread into `use(plugin, options)`
  // — handed over whole, the options object is read as an empty preset and
  // unified refuses it.
  const add = (processor: any, plugin: UnifiedPlugin) =>
    Array.isArray(plugin) ? processor.use(...plugin) : processor.use(plugin)

  const processor: any = unified().use(remarkParse)
  if (options.gfm ?? true) processor.use(remarkGfm)
  for (const plugin of options.remarkPlugins ?? []) add(processor, plugin)
  processor.use(remarkRehype, {
    allowDangerousHtml: options.allowDangerousHtml ?? false
  })
  if (options.allowDangerousHtml) {
    // Optional peer: only the projects that actually pass raw HTML through
    // pay for parse5.
    const mod = (await import('rehype-raw').catch(() => {
      throw new Error(
        'allowDangerousHtml requires the `rehype-raw` package. Install it, or leave the option off.'
      )
    })) as unknown as { default: Plugin }
    processor.use(mod.default)
  }
  if (options.headingIds ?? true) processor.use(rehypeSlug).use(nameEmpty)
  for (const plugin of options.rehypePlugins ?? []) add(processor, plugin)
  processor.use(rehypeStringify, { allowDangerousHtml: options.allowDangerousHtml ?? false })
  return processor.freeze()
}

interface HastNode {
  tagName?: string
  properties?: { id?: unknown }
  children?: HastNode[]
}

/**
 * An id for a heading of an emoji or punctuation alone.
 *
 * rehype-slug leaves it `id=""`, which nothing can link to. It is `section`,
 * as the markdown renderer has it, or the next number that is free.
 */
function nameEmpty() {
  return (tree: unknown): void => {
    const taken = new Set<unknown>()
    const empty: { id?: unknown }[] = []
    const visit = ({ tagName, properties, children }: HastNode): void => {
      if (properties?.id === '' && /^h[1-6]$/.test(tagName ?? '')) empty.push(properties)
      else if (properties?.id !== undefined) taken.add(properties.id)
      children?.forEach(visit)
    }
    visit(tree as HastNode)
    for (const properties of empty) {
      let id = 'section'
      for (let n = 1; taken.has(id); n++) id = `section-${n}`
      taken.add(id)
      properties.id = id
    }
  }
}

/** Do these set every option to the same value? */
function same(a: UnifiedOptions, b: UnifiedOptions): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof UnifiedOptions>
  return [...keys].every(key => a[key] === b[key])
}

/** What `ctx.markdown({ renderer })` handed over, checked to be options at all. */
function perCallOptions(value: unknown): UnifiedOptions & object {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(
      `unifiedRenderer(): ctx.markdown({ renderer }) takes unifiedRenderer() options, such as { headingIds: false }; got ${
        value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value
      }`
    )
  }
  return value as UnifiedOptions
}

export default unifiedRenderer
