import { defineCollection, defineConfig, s } from 'velite'

// velite's helpers where real schemas put them: chained, nested inside zod,
// and the ones that read the body or other documents.
const posts = defineCollection({
  name: 'Post',
  pattern: 'posts/**/*.md',
  schema: s.object({
    title: s.string(),
    // A helper with a chain. The chain was dropped, so `.optional()` went and
    // a post without the field failed validation.
    updated: s.isodate().optional(),
    cover: s.image().optional(),
    // Helpers inside zod. `s.image()` became `z.image()`, which zod does not
    // have, and the migrated config threw on load.
    gallery: s.array(s.image()).optional(),
    seo: s.object({ og: s.image(), published: s.isodate() }).optional(),
    // The raw body. It became a `raw: z.string()` field that nothing filled.
    raw: s.raw(),
    // A string velite checked for uniqueness. It was dropped from the schema.
    code: s.unique('codes')
  })
})

export default defineConfig({ root: 'content', collections: { posts } })
