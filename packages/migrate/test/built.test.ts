import { describe, expect } from 'vitest'
import { createBuilder, formatDiagnostics } from '../../contentmap/src/index.ts'
import { fixtureTest, type Fixture } from '../../contentmap/test/helpers.ts'
import { migrate, type MigrationResult, type Note, type SourceTool } from '../src/index.ts'

/**
 * Configs whose migration looked right and was not, built for real.
 *
 * Each one produced a config that parses and reads well. Only building it and
 * looking at the documents showed what was missing, so that is what these do.
 */
interface Built {
  result: MigrationResult
  config: string
  errors: number
  /** The build's diagnostics, for a readable failure. */
  report: string
  documents(collection: string): Record<string, unknown>[]
}

async function migrateAndBuild(
  fixture: Fixture,
  tool: SourceTool,
  source: string,
  files: Record<string, string>
): Promise<Built> {
  for (const [path, content] of Object.entries(files)) await fixture.write(path, content)
  const result = migrate(source, tool)
  await fixture.write('contentmap.config.ts', result.config)
  const builder = createBuilder({ root: fixture.dir })
  try {
    const built = await builder.build()
    return {
      result,
      config: result.config,
      errors: built.errors,
      report: `${formatDiagnostics(built)}\n${result.config}`,
      documents: collection => [...builder.documentsOf(collection)]
    }
  } finally {
    await builder.close()
  }
}

const note = (result: MigrationResult, where: string): Note | undefined =>
  result.notes.find(n => (n.collection ? `${n.collection}.${n.subject}` : n.subject) === where)

describe('velite schemas', () => {
  fixtureTest('renames `s` wherever it is velite’s, and nowhere else', async ({ fixture }) => {
    // Found by text, `s.`, it missed every chain prettier had broken after the
    // `s`, which left `s is not defined` on load, and it renamed a callback's
    // own `s` and the end of a sentence.
    const built = await migrateAndBuild(
      fixture,
      'velite',
      `import { defineConfig, s } from 'velite'
const link = s
  .string()
  .url()
  .optional()
export default defineConfig({
  collections: {
    posts: {
      name: 'Post',
      pattern: '*.md',
      schema: s.object({
        link,
        code: s
          .string()
          .regex(/^s.+$/, "it's a code, like s.one")
          .optional(),
        tags: s.string().transform(v => v.split(',').map(s => s.trim()))
      })
    }
  }
})
`,
      { 'content/a.md': '---\nlink: https://example.com\ncode: s1\ntags: x , y\n---\n' }
    )

    expect(built.errors, built.report).toBe(0)
    expect(built.documents('posts')).toMatchObject([
      { link: 'https://example.com', code: 's1', tags: ['x', 'y'] }
    ])
    expect(built.config).toContain('"it\'s a code, like s.one"')
  })
})
