import { createHighlighter } from 'shiki'
import { describe, expect, it, vi } from 'vitest'
import { markdown } from '../../markdown/src/index.ts'
import { shiki } from '../src/index.ts'

vi.mock('shiki', async original => {
  const actual = await original<typeof import('shiki')>()
  return { ...actual, createHighlighter: vi.fn(actual.createHighlighter) }
})

const meta = {
  id: 'a',
  filePath: 'a.md',
  fileName: 'a.md',
  directory: '.',
  extension: '.md',
  path: 'a',
  slug: 'a',
  digest: 'x'
}

/** Render a document through the default renderer with highlighting on. */
async function render(body: string, options?: Parameters<typeof shiki>[0]): Promise<string> {
  const renderer = markdown({ extensions: [await shiki(options)] })
  return String(await renderer.toHtml({ body, path: '/a.md', meta }))
}

describe('the highlighter', () => {
  it('is made once for the same themes and languages', async () => {
    // Each edit of the config under `contentmap dev` calls shiki() again, and
    // Node keeps the old config for good, so its grammars stayed in memory.
    // From the tenth, Shiki printed "10 instances have been created".
    const created = vi.mocked(createHighlighter)
    created.mockClear()
    const options = { langs: ['css', 'typescript'], theme: 'nord' } as const
    // At once too: a config may highlight for more than one renderer.
    await Promise.all([shiki(options), shiki(options)])
    await shiki({ ...options, transformers: [] })
    expect(created).toHaveBeenCalledTimes(1)
  })

  it('is not shared with one that loads other languages', async () => {
    await shiki({ langs: ['css', 'typescript', 'rust'], theme: 'nord' })
    const html = await render('```rust\nfn main() {}\n```', { langs: ['css'], theme: 'nord' })
    expect(html).toContain('<span>fn main() {}</span>')
  })

  it('is asked for again after it could not be made', async () => {
    vi.mocked(createHighlighter).mockRejectedValueOnce(new Error('EMFILE'))
    const options = { langs: ['css'], theme: 'andromeeda' } as const
    await expect(shiki(options)).rejects.toThrow('EMFILE')
    await expect(shiki(options)).resolves.toHaveProperty('renderer')
  })
})

describe('shiki highlighting', () => {
  it('colours a language it knows', async () => {
    const html = await render('```ts\nconst answer: number = 42\n```')

    expect(html).toContain('class="shiki')
    // Tokens carry colours, which is the entire point.
    expect(html).toMatch(/<span style="color:#[0-9A-Fa-f]{6}">const/)
  })

  it('renders an unknown language rather than failing the build', async () => {
    // ```mermaid in a corpus of a thousand documents must not fail a build over
    // a missing grammar. It is content, not a configuration error.
    const html = await render('```mermaid\ngraph TD; A-->B;\n```')

    expect(html).toContain('graph TD')
    expect(html).toContain('class="shiki')
  })

  it('renders a fence with no language at all', async () => {
    const html = await render('```\nplain text here\n```')

    expect(html).toContain('plain text here')
  })

  it('emits CSS variables for a light/dark pair', async () => {
    // A build-time highlighter has already committed to a palette. Variables
    // are what let the page switch without re-highlighting.
    const html = await render('```ts\nconst a = 1\n```', {
      theme: { light: 'github-light', dark: 'github-dark' }
    })

    expect(html).toContain('--shiki-dark')
  })

  it('loads only the languages asked for', async () => {
    // Every grammar is parsed and held in memory, so the default list is short
    // and an explicit one has to actually narrow it.
    const html = await render('```python\nx = 1\n```', { langs: ['typescript'] })

    // Rendered as plain text, since python was not loaded.
    expect(html).toContain('x = 1')
    expect(html).not.toMatch(/<span style="color:#[0-9A-Fa-f]{6}">x<\/span>/)
  })

  it('leaves prose untouched', async () => {
    const html = await render('# Heading\n\nSome **bold** prose.\n')

    expect(html).toContain('<h1')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).not.toContain('class="shiki')
  })

  it('keeps inline code out of it', async () => {
    // Inline `code` is not a fence and has no language; highlighting it would
    // wrap every backtick in a <pre>.
    const html = await render('Use `npm install` to begin.')

    expect(html).toContain('<code>npm install</code>')
    expect(html).not.toContain('class="shiki')
  })

  it('rejects a defaultLanguage it did not load, at config time', async () => {
    // Shiki throws "Language `x` not found" from inside codeToHtml, which
    // surfaces mid-build against whichever document happened to have a bare
    // fence. A fallback whose whole purpose is to never fail has to be checked
    // when the config loads, not when a document trips over it.
    await expect(shiki({ langs: ['typescript'], defaultLanguage: 'python' })).rejects.toThrow(
      /defaultLanguage "python" is not loaded/
    )
  })

  it('passes fence metadata to transformers', async () => {
    // Line highlighting, diff markers and twoslash all read this. Dropping it
    // made `transformers` far less useful than it looked.
    let seen: unknown
    const spy = {
      name: 'spy',
      preprocess(_code: string, options: { meta?: unknown }) {
        seen = options.meta
      }
    }

    await render('```ts {1,3}\nconst a = 1\n```', { transformers: [spy as never] })

    expect(seen).toEqual({ __raw: '{1,3}' })
  })

  it('reads metadata attached without a space', async () => {
    // VitePress and others write ```js{1,3}. Treating that as a language name
    // loses the highlighting silently. No language name contains a brace.
    let seen: unknown
    const spy = {
      name: 'spy',
      preprocess(_code: string, options: { meta?: unknown }) {
        seen = options.meta
      }
    }

    const html = await render('```ts{1,3}\nconst a = 1\n```', { transformers: [spy as never] })

    expect(seen).toEqual({ __raw: '{1,3}' })
    expect(html).toMatch(/<span style="color:#[0-9A-Fa-f]{6}">const/)
  })

  it('leaves a plain fence without metadata', async () => {
    let seen: unknown = 'untouched'
    const spy = {
      name: 'spy',
      preprocess(_code: string, options: { meta?: unknown }) {
        seen = options.meta
      }
    }

    await render('```ts\nconst a = 1\n```', { transformers: [spy as never] })

    expect(seen).toBeUndefined()
  })

  it('uses defaultLanguage for a fence with no language, and only for that', async () => {
    // The README says an unloaded language renders as plain text, and that
    // defaultLanguage is for a fence that declares none. An unloaded
    // language was given defaultLanguage too, so with `defaultLanguage:
    // 'typescript'` a ```mermaid block was coloured as TypeScript.
    const options = { defaultLanguage: 'typescript' } as const
    const bare = await render('```\nconst answer = 42\n```', options)
    const unknown = await render('```mermaid\nconst answer = 42\n```', options)

    expect(bare).toMatch(/<span style="color:#[0-9A-Fa-f]{6}">const/)
    expect(unknown).toContain('const answer = 42')
    expect(unknown).not.toMatch(/<span style="color:#[0-9A-Fa-f]{6}">const/)
  })

  it('reads a language whatever its case', async () => {
    // ```JSON, ```JS and ```Bash are common, and GitHub highlights them. Shiki
    // knows its languages in lower case only, so they came out as plain text.
    for (const lang of ['TS', 'TypeScript', 'JS']) {
      expect(await render(`\`\`\`${lang}\nconst a = 1\n\`\`\``)).toMatch(
        /<span style="color:#[0-9A-Fa-f]{6}">const/
      )
    }
  })

  it('colours terminal output in an ansi fence', async () => {
    // `ansi` is built into Shiki rather than a grammar, so it is never in the
    // list of loaded ones and `langs` does not take it. Its fences were plain
    // text, with the colour codes printed in it.
    const html = await render('```ansi\n\u001b[32mpassed\u001b[0m\n```')

    expect(html).toMatch(/<span style="color:#[0-9A-Fa-f]{6}">passed</)
    expect(html).not.toContain('[32m')
  })

  it('honours a language alias', async () => {
    // `js` and `javascript` are the same grammar, and people write both.
    const html = await render('```js\nconst a = 1\n```')

    expect(html).toMatch(/<span style="color:#[0-9A-Fa-f]{6}">const/)
  })
})
