import { defineCollection, defineConfig } from '@content-collections/core'
import { z } from 'zod'

const shout = (value: string) => value.toUpperCase()

// `_meta` destructured off the document. contentmap hands the transform the
// schema's output, so it read as undefined and `_meta.path` threw.
const authors = defineCollection({
  name: 'authors',
  directory: 'content/authors',
  include: '*.md',
  schema: z.object({ name: z.string() }),
  transform: ({ _meta, ...author }) => ({ ...author, id: _meta.path })
})

const posts = defineCollection({
  name: 'posts',
  directory: 'content/posts',
  include: '*.md',
  schema: z.object({ title: z.string(), author: z.string(), content: z.string() }),
  transform: async (document, context) => {
    // Synchronous in content-collections, a promise in contentmap, so
    // `.find` was not a function.
    const author = context.documents(authors).find(a => a.id === document.author)
    // content-collections hands the input to the function; contentmap calls
    // it with nothing, so `content` was undefined.
    const words = await context.cache(document.content, async content => content.split(/\s+/).filter(Boolean).length)
    return { ...document, authorName: author?.name, words }
  }
})

// The context destructured, and a transform that was not async.
const notes = defineCollection({
  name: 'notes',
  directory: 'content/notes',
  include: '*.md',
  schema: z.object({ author: z.string() }),
  transform: (note, { documents }) => ({
    ...note,
    by: documents(authors).find(a => a.id === note.author)?.name
  })
})

const loud = defineCollection({
  name: 'loud',
  directory: 'content/notes',
  include: '*.md',
  schema: z.object({ author: z.string() }),
  transform: async (note, { cache }) => ({ ...note, shouted: await cache(note.author, shout) })
})

// The document's own `_meta` moved onto the context, another document's left
// where it is, in a transform whose destructured context also has a call
// rewritten. Offsets from before that rewrite garbled the parameter list, and
// `a._meta` became the page's own path.
const pages = defineCollection({
  name: 'pages',
  directory: 'content/notes',
  include: '*.md',
  schema: z.object({ author: z.string() }),
  transform: (page, { documents }) => ({
    ...page,
    path: page._meta.path,
    by: documents(authors).find(a => a._meta.path === page.author)?.name
  })
})

// A method that is not async, calling documents(): it has to become an async
// function, not `function ction`.
const counts = defineCollection({
  name: 'counts',
  directory: 'content/notes',
  include: '*.md',
  schema: z.object({ author: z.string() }),
  transform(note, context) {
    const all = context.documents(authors)
    return { ...note, authors: all.length }
  }
})

// cache()'s function takes a parameter named like its input, the usual way to
// write it. A default parameter, `(content = content)`, read itself.
const words = defineCollection({
  name: 'words',
  directory: 'content/posts',
  include: '*.md',
  schema: z.object({ title: z.string(), author: z.string(), content: z.string() }),
  transform: async ({ content, ...post }, { cache }) => ({
    ...post,
    words: await cache(content, async content => content.split(/\s+/).filter(Boolean).length)
  })
})

export default defineConfig({ collections: [authors, posts, notes, loud, pages, counts, words] })
