import type { MdxHost } from 'contentmap'

/** Attributes that address a resource, as `ctx.markdown()` reads them. */
const URLS = new Set(['src', 'href', 'poster', 'data-src', 'dataSrc'])

interface Attribute {
  type?: string
  name?: string
  value?: unknown
}

interface Node {
  type?: string
  tagName?: string
  name?: string | null
  properties?: Record<string, unknown>
  attributes?: Attribute[]
  children?: Node[]
}

/**
 * A rehype plugin that copies the files a document refers to, and points the
 * document at the copies, as `ctx.markdown()` does.
 *
 * HTML elements only, written as Markdown or as JSX. What `src` means to a
 * component is the component's business: `<Figure src="./a.png" />` stays as
 * written, and so does a URL in an expression.
 */
export function copyAssets(host: MdxHost): () => (tree: Node) => Promise<void> {
  return () => (tree: Node) => visit(tree, host)
}

async function visit(node: Node, host: MdxHost): Promise<void> {
  if (node.type === 'element') {
    const properties = (node.properties ??= {})
    await rewrite(node.tagName ?? '', Object.keys(properties), {
      get: name => properties[name],
      set: (name, value) => void (properties[name] = value)
    })
  } else if (node.name && /^mdxJsx(?:Flow|Text)Element$/.test(node.type ?? '')) {
    const attributes = (node.attributes ??= [])
    const find = (name: string) => attributes.find(attribute => attribute.name === name)
    if (/^[a-z][a-z0-9]*$/.test(node.name)) {
      await rewrite(
        node.name,
        attributes.flatMap(attribute => attribute.name ?? []),
        {
          get: name => find(name)?.value,
          set: (name, value) => {
            const attribute = find(name)
            if (attribute) attribute.value = String(value)
            else attributes.push({ type: 'mdxJsxAttribute', name, value: String(value) })
          }
        }
      )
    }
  }
  for (const child of node.children ?? []) await visit(child, host)

  async function rewrite(
    tag: string,
    names: readonly string[],
    attributes: { get(name: string): unknown; set(name: string, value: string | number): void }
  ): Promise<void> {
    for (const name of names) {
      const url = attributes.get(name)
      if (!URLS.has(name) || typeof url !== 'string') continue
      const asset = await host.resolveAsset(url)
      if (!asset) continue
      attributes.set(name, asset.src)
      // The size stops the page from jumping as the image loads.
      const sized = names.includes('width') || names.includes('height')
      if (tag === 'img' && name === 'src' && asset.width && asset.height && !sized) {
        attributes.set('width', asset.width)
        attributes.set('height', asset.height)
      }
    }
  }
}
