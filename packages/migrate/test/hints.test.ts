import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createBuilder, formatDiagnostics } from '../../contentmap/src/index.ts'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { migrate, type MigrationResult } from '../src/index.ts'

/**
 * Hints that hand the user code, run as the user would run them.
 *
 * A hint is the codemod's answer for what it cannot convert, and one that does
 * not work is worse than none: the s.unique() hint said to read
 * `ctx.documents(...)`, which for a collection's own documents is a cycle the
 * build aborts on. So each one here is pasted into a transform and built.
 */
const FIXTURES = resolve(import.meta.dirname, 'fixtures')

const hintOf = (result: MigrationResult, where: string): string =>
  result.notes.find(n => `${n.collection}.${n.subject}` === where)?.hint ?? ''

/** The backticked code in a hint that mentions `needle`. */
function codeIn(hint: string, needle: string): string {
  const found = [...hint.matchAll(/`([^`]+)`/g)].map(m => m[1]!).find(c => c.includes(needle))
  if (!found) throw new Error(`no code mentioning ${needle} in: ${hint}`)
  return found
}

async function build(fixture: Fixture, schema: string, body: string) {
  await fixture.write(
    'contentmap.config.ts',
    `import { defineCollection, defineConfig } from 'contentmap'
import { z } from 'zod'
const posts = defineCollection({
  name: 'posts', directory: 'content', include: '*.md',
  schema: z.object(${schema}),
  transform: async (doc, ctx) => {
    ${body}
  }
})
export default defineConfig({ collections: { posts } })
`
  )
  const builder = createBuilder({ root: fixture.dir })
  try {
    const result = await builder.build()
    return { result, documents: builder.documentsOf('posts'), report: formatDiagnostics(result) }
  } finally {
    await builder.close()
  }
}

describe('hints that hand you code', () => {
  fixtureTest('the s.unique() check builds, and catches a duplicate', async ({ fixture }) => {
    const source = readFileSync(join(FIXTURES, 'velite-helpers', 'velite.config.ts'), 'utf8')
    const check = codeIn(hintOf(migrate(source, 'velite'), 'posts.code (s.unique)'), 'siblings')

    await fixture.write('content/a.md', '---\ncode: one\n---\n')
    await fixture.write('content/b.md', '---\ncode: two\n---\n')
    const clean = await build(fixture, '{ code: z.string() }', `${check}\n    return doc`)
    expect(clean.result.errors, clean.report).toBe(0)
    expect(clean.documents.map(d => d['code']).sort()).toEqual(['one', 'two'])

    await fixture.write('content/c.md', '---\ncode: one\n---\n')
    const duplicate = await build(fixture, '{ code: z.string() }', `${check}\n    return doc`)
    expect(duplicate.report).toContain('code is not unique')
  })

  fixtureTest('a reference to its own type is looked up without a cycle', async ({ fixture }) => {
    // The reference hint said to resolve it with `ctx.documents("<collection>")`.
    // For `of: Post` inside Post that is the collection reading itself, which
    // the build aborts on as a cycle.
    const result = migrate(
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
export const Post = defineDocumentType(() => ({
  name: 'Post',
  filePathPattern: '*.md',
  contentType: 'data',
  fields: {
    title: { type: 'string', required: true },
    next: { type: 'reference', of: Post },
    related: { type: 'list', of: { type: 'reference', of: Post } }
  }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Post] })
`,
      'contentlayer2'
    )
    const one = codeIn(hintOf(result, 'posts.next'), 'siblings')
    const many = codeIn(hintOf(result, 'posts.related[]'), 'siblings')

    // contentlayer stored a reference as the target's `_id`: its path.
    await fixture.write('content/a.md', '---\ntitle: A\nnext: b.md\nrelated: [b.md, c.md]\n---\n')
    await fixture.write('content/b.md', '---\ntitle: B\n---\n')
    await fixture.write('content/c.md', '---\ntitle: C\n---\n')
    const built = await build(
      fixture,
      '{ title: z.string(), next: z.string().optional(), related: z.array(z.string()).optional() }',
      `const next = ${one}
    const related = ${many}
    return { ...doc, nextTitle: next?.title, relatedTitles: related.map(p => p.title) }`
    )

    expect(built.result.errors, built.report).toBe(0)
    const a = built.documents.find(d => d._meta.id === 'a')
    expect(a?.['nextTitle']).toBe('B')
    expect(a?.['relatedTitles']).toEqual(['B', 'C'])
  })

  it('still sends a reference to another type to documents()', () => {
    const result = migrate(
      `import { defineDocumentType, makeSource } from 'contentlayer2/source-files'
const Author = defineDocumentType(() => ({ name: 'Author', filePathPattern: 'a/*.md', fields: {} }))
const Post = defineDocumentType(() => ({
  name: 'Post', filePathPattern: 'p/*.md', fields: { author: { type: 'reference', of: Author } }
}))
export default makeSource({ contentDirPath: 'content', documentTypes: [Author, Post] })
`,
      'contentlayer2'
    )
    expect(hintOf(result, 'posts.author')).toContain('ctx.documents(')
  })
})
