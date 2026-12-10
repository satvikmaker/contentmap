// Shell blocks render as a terminal, not as an empty window: a `$` prompt in
// front of every command, as on the home page, and "Terminal" in the title bar
// where Expressive Code leaves a blank strip.
//
// The prompt is drawn by CSS, so the copy button, selecting the text, and
// screen readers all get the command alone. A line gets one only if it starts a
// command: comments, blank lines and the continuation of a line ending in `\`,
// `&&`, `|` or `||` don't.

/** Languages Expressive Code frames as a terminal and that use a `$` prompt. */
const SHELLS = new Set(['sh', 'bash', 'shell', 'shellscript', 'zsh', 'fish'])
const CONTINUES = /(?:\\|&&|\|\|?)$/

/** @returns {import('@astrojs/starlight/expressive-code').ExpressiveCodePlugin} */
export function terminal() {
  return {
    name: 'contentmap-terminal',
    baseStyles: `
      .frame.is-terminal .ec-line.is-command .code::before {
        content: '$';
        content: '$' / '';
        margin-inline-end: 1ch;
        color: var(--sl-color-accent);
        user-select: none;
        -webkit-user-select: none;
      }
      .frame.is-terminal:not(.has-title) .header .title:empty::before {
        content: 'Terminal';
        content: 'Terminal' / '';
      }
      .frame.is-terminal .header {
        font-family: var(--sl-font-mono);
        font-size: 0.75rem;
        letter-spacing: 0;
        color: var(--sl-color-gray-3);
      }
    `,
    hooks: {
      postprocessRenderedLine: ({ codeBlock, line, lineIndex, renderData }) => {
        const { frame = 'auto' } = codeBlock.props
        if ((frame !== 'auto' && frame !== 'terminal') || !SHELLS.has(codeBlock.language)) return
        const text = line.text.trim()
        if (text === '' || text.startsWith('#')) return
        const previous =
          lineIndex > 0 ? (codeBlock.getLine(lineIndex - 1)?.text.trimEnd() ?? '') : ''
        if (CONTINUES.test(previous)) return
        const properties = renderData.lineAst.properties
        const className = Array.isArray(properties.className) ? properties.className : []
        properties.className = [...className, 'is-command']
      }
    }
  }
}
