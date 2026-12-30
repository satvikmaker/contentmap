/** Attributes that hold one URL. `srcset` holds a list, and is split below. */
const URL_ATTRIBUTES = new Set(['href', 'src', 'poster', 'cite', 'data'])

// A comment, a script or a style whole, so nothing inside one is read as a
// tag, or else one opening tag with its quoted values intact.
const TAG =
  /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>|<[a-z](?:"[^"]*"|'[^']*'|[^"'>])*>/gi

const ATTRIBUTE = /([^\s=<>/"']+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/g

/**
 * Point every link and image in rendered HTML at its full address.
 *
 * On a page `/images/a.png` is this site's. In a feed reader there is no such
 * site: images were blank and links went nowhere, though the same HTML worked
 * on the page. `#section` becomes a link to that section of the page.
 */
export function absoluteLinks(html: string, base: string): string {
  const to = (url: string): string => {
    // One that is whole already stays as written. So does one with a character
    // reference ("&#x2F;"): it is not decoded here, so what it spells is
    // unknown.
    if (url.trim() === '' || url.includes('&#') || /^\s*[a-z][a-z\d+.-]*:/i.test(url)) return url
    try {
      return new URL(url, base).href.replaceAll('"', '%22')
    } catch {
      return url
    }
  }
  return html.replace(TAG, (tag, raw?: string) => {
    if (raw !== undefined || tag.startsWith('<!--')) return tag
    return tag.replace(ATTRIBUTE, (whole, name: string, equals: string, quoted: string) => {
      const attribute = name.toLowerCase()
      const list = attribute === 'srcset'
      if (!list && !URL_ATTRIBUTES.has(attribute)) return whole
      const quote = quoted[0] === '"' || quoted[0] === "'" ? quoted[0] : ''
      const value = quote ? quoted.slice(1, -1) : quoted
      return `${name}${equals}${quote || '"'}${list ? srcset(value, to) : to(value)}${quote || '"'}`
    })
  })
}

/**
 * The URLs of a `srcset`, each up to whitespace, as the HTML standard splits
 * them. A comma may be part of one, so splitting at commas broke those.
 */
function srcset(value: string, to: (url: string) => string): string {
  return value.replace(
    /([\s,]*)(\S*[^\s,])([^,]*)/g,
    (_, before: string, url: string, descriptor: string) => before + to(url) + descriptor
  )
}
