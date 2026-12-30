import { TextDocument } from 'vscode-languageserver-textdocument'

export interface Region {
  /**
   * The frontmatter as a YAML document of its own, on the lines and columns it
   * has in the file. So nothing found in it has to be translated back.
   */
  yaml: TextDocument
  /** The line of the closing fence. Undefined while there is none. */
  close: number | undefined
}

const FENCE = /^---[ \t]*$/

/**
 * The YAML frontmatter of a Markdown document, as contentmap reads it: `---`
 * on the first line, up to the next line that is only `---`.
 *
 * Without a closing fence there is none as far as the build is concerned, but
 * someone is probably typing it. It then goes to the first blank line or
 * heading, so completion works from the first field on.
 */
export function frontmatter(document: TextDocument): Region | undefined {
  const text = document.getText()
  const lines = text.split(/\r?\n/)
  if (!FENCE.test(lines[0]!.replace(/^\ufeff/, ''))) return undefined

  let close: number | undefined
  for (let i = 1; i < lines.length; i++) {
    if (FENCE.test(lines[i]!)) {
      close = i
      break
    }
  }
  let end = close
  if (end === undefined) {
    end = lines.findIndex((line, i) => i > 1 && (line.trim() === '' || /^#{1,6} /.test(line)))
    if (end === -1) end = lines.length
  }

  const from = document.offsetAt({ line: 1, character: 0 })
  const to = end < lines.length ? document.offsetAt({ line: end, character: 0 }) : text.length
  return {
    // The first line is left empty in place of the fence, which YAML would
    // read as the start of a second document.
    yaml: TextDocument.create(document.uri, 'yaml', document.version, `\n${text.slice(from, to)}`),
    close
  }
}
