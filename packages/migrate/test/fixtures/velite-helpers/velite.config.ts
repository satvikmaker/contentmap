import { defineCollection, defineConfig, s } from 'velite'

// Shared fragments declared once and used by name, as velite's own docs
// write them. Carried over with only the namespace renamed, they called
// date and image helpers zod does not have, and the config threw on load.
const timestamps = s.object({ published: s.isodate(), modified: s.isodate().optional() })
const shots = s.array(s.image())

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
    code: s.unique('codes'),
    dates: timestamps.optional(),
    shots: shots.optional()
  })
})

export default defineConfig({ root: 'content', collections: { posts } })
