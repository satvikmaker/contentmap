import { defineCollection, defineConfig } from '@content-collections/core'

// The schema as content-collections took it before Standard Schema: a
// function that is handed zod and returns the shape. It was copied across
// unchanged, contentmap cannot validate with a function, and the report said
// nothing needed attention. The same versions gave each document its body as
// `content` without the schema naming it, which a migrated schema has to.
const posts = defineCollection({
  name: 'posts',
  directory: 'content/posts',
  include: '**/*.md',
  schema: z => ({
    title: z.string(),
    tags: z.array(z.string()).optional()
  })
})

// The parameter named something else.
const notes = defineCollection({
  name: 'notes',
  directory: 'content/notes',
  include: '**/*.md',
  schema: zod => ({ text: zod.string().min(1) })
})

// A block body, which has no shape to lift out.
const pages = defineCollection({
  name: 'pages',
  directory: 'content/pages',
  include: '**/*.md',
  schema: z => {
    const heading = z.string()
    return { heading }
  }
})

export default defineConfig({ collections: [posts, notes, pages] })
