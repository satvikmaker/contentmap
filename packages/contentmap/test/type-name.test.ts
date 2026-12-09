import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBuilder } from '../src/builder.ts'
import { legacyPascalSingular, pascalSingular } from '../src/config/type-name.ts'
import { fixtureTest } from './helpers.ts'

const SRC = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

describe('generated type names', () => {
  // Found building contentmap's own website: a `releases` collection was
  // exported as `type Releas`. Collection names people actually use.
  it.each([
    ['posts', 'Post'],
    ['authors', 'Author'],
    ['releases', 'Release'],
    ['cases', 'Case'],
    ['courses', 'Course'],
    ['databases', 'Database'],
    ['responses', 'Response'],
    ['phrases', 'Phrase'],
    ['caches', 'Cache'],
    ['categories', 'Category'],
    ['stories', 'Story'],
    ['entries', 'Entry'],
    ['movies', 'Movie'],
    ['cookies', 'Cookie'],
    ['series', 'Series'],
    ['news', 'News'],
    ['data', 'Data'],
    ['boxes', 'Box'],
    ['matches', 'Match'],
    ['wishes', 'Wish'],
    ['addresses', 'Address'],
    ['classes', 'Class'],
    ['statuses', 'Status'],
    ['buses', 'Bus'],
    ['houses', 'House'],
    ['causes', 'Cause'],
    ['aliases', 'Alias'],
    ['quizzes', 'Quiz'],
    ['people', 'Person'],
    ['analyses', 'Analysis'],
    ['status', 'Status'],
    ['blogPosts', 'BlogPost'],
    ['caseStudies', 'CaseStudy'],
    ['productReleases', 'ProductRelease'],
    ['FAQs', 'FAQ'],
    ['POSTS', 'POST'],
    ['posts2', 'Posts2']
  ])('%s -> %s', (name, expected) => {
    expect(pascalSingular(name)).toBe(expected)
  })

  it('keeps the names earlier versions produced for the deprecated aliases', () => {
    expect(legacyPascalSingular('releases')).toBe('Releas')
    expect(legacyPascalSingular('series')).toBe('Sery')
    expect(legacyPascalSingular('posts')).toBe('Post')
  })

  fixtureTest('emits the old name as a deprecated alias, and only when it changed', async ({ fixture }) => {
    await fixture.write(
      'contentmap.config.ts',
      `import { defineConfig, defineCollection } from ${JSON.stringify(SRC)}\n` +
        `import { z } from 'zod'\n` +
        `const releases = defineCollection({ directory: 'content', include: '*.md', schema: z.object({ title: z.string() }) })\n` +
        `const posts = defineCollection({ directory: 'content', include: '*.md', schema: z.object({ title: z.string() }) })\n` +
        `export default defineConfig({ collections: { releases, posts } })\n`
    )
    await fixture.write('content/a.md', '---\ntitle: A\n---\n')
    await createBuilder({ root: fixture.dir }).build()

    const dts = await readFile(join(fixture.dir, '.contentmap/index.d.ts'), 'utf8')
    expect(dts).toContain('export type Release = InferDoc<typeof __config, "releases">')
    expect(dts).toContain('export type Releas = Release')
    expect(dts).toContain('export type ReleasIndex = ReleaseIndex')
    expect(dts).toMatch(/@deprecated Renamed to `Release`/)
    // `posts` was always `Post`; nothing to alias.
    expect(dts).not.toMatch(/export type \w+ = Post\b/)
  })
})
