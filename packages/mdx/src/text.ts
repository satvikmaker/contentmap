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
