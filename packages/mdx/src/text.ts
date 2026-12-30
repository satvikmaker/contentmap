import { htmlToHeadings, htmlToPlain, slugify } from 'contentmap'

/**
 * What an MDX document shows, as HTML.
 *
 * Core derives plain text, headings and what is built on them from HTML, and
 * MDX compiles to JavaScript. Read as Markdown instead, as it was, the source
 * put its `import` lines at the start of every excerpt, listed headings that
 * are commented out, and gave a heading with an expression in it an id the
 * page does not have.
 *
 * Only the text and the heading ids matter to what reads it, so attributes
 * are left out. A component's children are kept, since most show them; what
 * else it renders is not known until it runs.
 */
export function textAsHtml(node: unknown): string {
  const { type, value, children } = node as {
    type?: string
    value?: string
    children?: readonly unknown[]
  }
  if (type === 'text') return escaped(value ?? '')
  if (type === 'mdxTextExpression' || type === 'mdxFlowExpression') {
    const shown = literal(node)
    return typeof shown === 'string' || typeof shown === 'number' ? escaped(String(shown)) : ''
  }

  const inside = (children ?? []).map(textAsHtml).join('')
  if (type === 'root') return inside
  if (type === 'element') {
    const { tagName = '', properties = {} } = node as {
      tagName?: string
      properties?: Record<string, unknown>
    }
    return hidden(properties['ariaHidden']) ? '' : wrapped(tagName, properties['id'], inside)
  }
  if (type === 'mdxJsxFlowElement' || type === 'mdxJsxTextElement') {
    const { name, attributes = [] } = node as {
      name?: string | null
      attributes?: readonly { name?: string; value?: unknown }[]
    }
    const attribute = (wanted: string): unknown => {
      const found = attributes.find(a => a.name === wanted)
      if (found === undefined || typeof found.value === 'string') return found?.value
      // `aria-hidden` with no value is `aria-hidden={true}`.
      return found.value === null || found.value === undefined ? true : literal(found.value)
    }
    if (hidden(attribute('aria-hidden'))) return ''
    // An HTML element written as JSX is what it says. A component on lines of
    // its own ends the paragraph before it, whatever it renders.
    if (name && /^[a-z][a-z0-9-]*$/.test(name)) return wrapped(name, attribute('id'), inside)
    return type === 'mdxJsxFlowElement' ? `<div>${inside}</div>` : inside
  }
  // `import`, `export`, comments and raw nodes show nothing.
  return ''
}

/**
 * A rehype plugin that gives a heading written as JSX an id.
 *
 * rehype-slug names the headings written as Markdown, and MDX does not use the
 * page's `components` for a literal `<h2>`, so nothing else would name this
 * one, and `ctx.toc()` linked to an id that was not on the page. One that may
 * have an id already, from a spread or an expression, is left alone. These
 * come after the others, so no id already on the page moves to one of them.
 */
export function nameHeadings(): (tree: unknown) => void {
  return tree => {
    const waiting: { text: string; id: { type: string; name: string; value: string } }[] = []
    const visit = (node: Element): void => {
      if (
        /^mdxJsx(?:Flow|Text)Element$/.test(node.type ?? '') &&
        /^h[1-6]$/.test(node.name ?? '')
      ) {
        const attributes = (node.attributes ??= [])
        const text = htmlToPlain(textAsHtml(node))
        if (text !== '' && attributes.every(({ name }) => name !== undefined && name !== 'id')) {
          const id = { type: 'mdxJsxAttribute', name: 'id', value: '' }
          attributes.push(id)
          waiting.push({ text, id })
        }
      }
      node.children?.forEach(visit)
    }
    visit(tree as Element)
    if (waiting.length === 0) return

    const taken = new Set(htmlToHeadings(textAsHtml(tree)).map(heading => heading.id))
    for (const { text, id } of waiting) {
      const base = slugify(text) || 'section'
      id.value = base
      for (let n = 1; taken.has(id.value); n++) id.value = `${base}-${n}`
      taken.add(id.value)
    }
  }
}

interface Element {
  type?: string
  name?: string | null
  attributes?: { type?: string; name?: string; value?: unknown }[]
  children?: Element[]
}

/** An icon beside a heading, or the copy of a formula that is only for sight. */
const hidden = (value: unknown): boolean => value === true || value === 'true'

function wrapped(tag: string, id: unknown, inside: string): string {
  if (tag === 'br' || tag === 'hr' || tag === 'img') return `<${tag}>`
  return `<${tag}${typeof id === 'string' ? ` id="${escaped(id)}"` : ''}>${inside}</${tag}>`
}

/** What `{' '}`, `{"a"}` or `{true}` holds. Any other expression is known only when it runs. */
function literal(node: unknown): unknown {
  const body = (
    node as { data?: { estree?: { body?: readonly { expression?: Expression }[] } | null } }
  ).data?.estree?.body
  const expression = body?.length === 1 ? body[0]?.expression : undefined
  if (expression?.type === 'TemplateLiteral' && expression.expressions?.length === 0) {
    return expression.quasis?.[0]?.value.cooked
  }
  return expression?.value
}

interface Expression {
  type?: string
  value?: unknown
  expressions?: readonly unknown[]
  quasis?: readonly { value: { cooked?: string } }[]
}

const escaped = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
