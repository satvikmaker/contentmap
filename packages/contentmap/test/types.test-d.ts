import { describe, expectTypeOf, it } from 'vitest'
import { z } from 'zod'
import { defineCollection, defineConfig } from '../src/config/define.ts'
import type { InferDoc, InferIndex } from '../src/infer.ts'
import type { Query } from '../src/runtime/index.ts'
import type { AnyDocument, DocumentMeta, DocumentOf } from '../src/types.ts'
import type { HasUnserializable, InvalidType, NotSerializable } from '../src/types.ts'

describe('serializability is enforced at compile time', () => {
  it('detects unemittable members', () => {
    expectTypeOf<HasUnserializable<{ a: string }>>().toEqualTypeOf<false>()
    expectTypeOf<HasUnserializable<{ a: Date; b: RegExp; c: URL }>>().toEqualTypeOf<false>()
    expectTypeOf<HasUnserializable<{ a: string[] }>>().toEqualTypeOf<false>()
    expectTypeOf<HasUnserializable<{ a: Map<string, number> }>>().toEqualTypeOf<false>()

    expectTypeOf<HasUnserializable<{ a: () => void }>>().toEqualTypeOf<true>()
    expectTypeOf<HasUnserializable<{ a: { b: () => void } }>>().toEqualTypeOf<true>()
    expectTypeOf<HasUnserializable<{ a: Array<() => void> }>>().toEqualTypeOf<true>()
    expectTypeOf<HasUnserializable<{ a: symbol }>>().toEqualTypeOf<true>()

    // `any` satisfies both branches of every conditional, so an unguarded
    // check resolves to `boolean` and rejects z.any() as unemittable.
    expectTypeOf<HasUnserializable<{ a: any }>>().toEqualTypeOf<false>()
    expectTypeOf<HasUnserializable<{ a: unknown }>>().toEqualTypeOf<false>()
    expectTypeOf<HasUnserializable<Record<string, unknown>>>().toEqualTypeOf<false>()
  })

  it('accepts a schema whose output is serializable', () => {
    const posts = defineCollection({
      name: 'posts',
      directory: 'content',
      include: '**/*.md',
      schema: z.object({ title: z.string(), date: z.coerce.date(), tags: z.array(z.string()) })
    })
    expectTypeOf(posts).not.toEqualTypeOf<InvalidType<NotSerializable, unknown>>()
    // Optional since 0.2: it defaults to the collection's key in `collections`.
    expectTypeOf(posts.name).toEqualTypeOf<string | undefined>()
  })

  it('degrades to a readable error type when the output cannot be written', () => {
    const bad = defineCollection({
      name: 'bad',
      directory: 'content',
      include: '**/*.md',
      schema: z.object({ render: z.custom<() => string>() })
    })
    // tsc prints the embedded sentence and a docs link rather than a
    // structural mismatch the reader has to decode.
    expectTypeOf(bad).toEqualTypeOf<InvalidType<NotSerializable, { render: () => string }>>()
  })
})

describe('afterBuild', () => {
  const posts = defineCollection({
    name: 'posts',
    directory: 'content',
    include: '**/*.md',
    schema: z.object({ title: z.string(), date: z.coerce.date() })
  })

  it('types documents by the definition passed in', () => {
    defineConfig({
      collections: { posts },
      afterBuild: ctx => {
        const [first] = ctx.documents(posts)
        expectTypeOf(first!.title).toEqualTypeOf<string>()
        expectTypeOf(first!.date).toEqualTypeOf<Date>()
        // The build-internal digest is stripped before a hook sees the
        // document, so the type must not offer it.
        expectTypeOf(first!._meta).toEqualTypeOf<Omit<DocumentMeta, 'digest'>>()
        expectTypeOf(first!._meta).not.toHaveProperty('digest')
        expectTypeOf(ctx.documents('posts')[0]!._meta).not.toHaveProperty('digest')
        // A name cannot carry a type, so it degrades to a loose document.
        expectTypeOf(ctx.documents('posts')).toEqualTypeOf<AnyDocument[]>()
        expectTypeOf(ctx.writeFile).returns.resolves.toEqualTypeOf<string>()
      }
    })
  })

  it('takes several hooks, sync or async', () => {
    defineConfig({ collections: { posts }, afterBuild: [() => {}, async () => {}] })
  })

  it('takes a hook that returns something, as a concise arrow does', () => {
    // `ctx => ctx.writeFile(…)` returns Promise<string>. A return type of
    // Promisable<void> rejected it, and `next build` failed on the example.
    defineConfig({ collections: { posts }, afterBuild: ctx => ctx.writeFile('search.json', '[]') })
  })
})

describe('reference inference', () => {
  const authors = defineCollection({
    name: 'authors',
    directory: 'content/authors',
    include: '**/*.yaml',
    schema: z.object({ id: z.string(), name: z.string() }),
    transform: d => ({ ...d, initials: d.name.slice(0, 1) })
  })

  it('recovers the target document type, including transform output', () => {
    expectTypeOf<DocumentOf<typeof authors>>().toExtend<{
      id: string
      name: string
      initials: string
      _meta: Omit<DocumentMeta, 'digest'>
    }>()
    expectTypeOf<DocumentOf<typeof authors>['_meta']>().not.toHaveProperty('digest')
  })

  it('falls back to a loose document when a collection is named as a string', () => {
    expectTypeOf<DocumentOf<'authors'>>().toEqualTypeOf<AnyDocument>()
  })

  it('accepts a definition with a transform wherever a collection is expected', () => {
    // It was typed CollectionDefinition<never, never>, which a transformed
    // definition is not assignable to. The test above only ever looked at
    // DocumentOf directly, so the call itself went untested until a real
    // `next build` of an example refused to compile.
    defineCollection({
      name: 'posts',
      directory: 'content/posts',
      include: '**/*.md',
      schema: z.object({ author: z.string() }),
      transform: async (doc, ctx) => {
        const author = await ctx.resolve(authors, doc.author)
        expectTypeOf(author.initials).toEqualTypeOf<string>()
        const all = await ctx.documents(authors)
        expectTypeOf(all[0]!.initials).toEqualTypeOf<string>()
        return doc
      }
    })
    defineConfig({
      collections: { authors },
      afterBuild: ctx => {
        expectTypeOf(ctx.documents(authors)[0]!.initials).toEqualTypeOf<string>()
      }
    })
  })
})

describe('a user-shaped config compiles', () => {
  it('accepts a collection with a transform', () => {
    // `transform` as a property with a function type is contravariant under
    // strictFunctionTypes, so a concrete collection stopped being assignable to
    // the erased CollectionDefinition that UserConfig.collections holds. Every
    // user with a transform got a type error inside their own config file, and
    // `next build` type-checks the project, so it failed the build outright.
    //
    // This asserts the intent, but it is NOT the gate: these tests import
    // `../src`, and the bug only appears through the emitted `.d.ts`. Reverting
    // the fix leaves this test green. `pnpm verify:types` is what catches it,
    // by type-checking a user-shaped project against the built package.
    const posts = defineCollection({
      name: 'posts',
      directory: 'content/posts',
      include: '**/*.md',
      schema: z.object({ title: z.string(), date: z.coerce.date(), content: z.string() }),
      transform: (doc, ctx) => ({ ...doc, slug: ctx.meta.slug })
    })

    const config = defineConfig({ collections: { posts } })

    // The config keeps the collection exactly as defined, transform included,
    // rather than widening it to the erased CollectionDefinition.
    expectTypeOf(config.collections.posts).toEqualTypeOf(posts)
  })
})

describe('a transform typed with an interface', () => {
  // An interface has no index signature, unlike a type alias of the same
  // shape. The generated type was `never`, and nothing read from it compiled.
  interface Entry {
    title: string
    words: number
    html: string
    related: Entry[]
  }
  const base = {
    directory: 'content',
    include: '*.md',
    schema: z.object({ title: z.string() })
  }
  const entries = defineCollection({
    ...base,
    name: 'entries',
    transform: ({ title }): Entry => ({ title, words: 1, html: '', related: [] })
  })
  const loaded = defineCollection({
    ...base,
    name: 'loaded',
    transform: async ({ title }): Promise<Entry> => ({ title, words: 1, html: '', related: [] })
  })
  const config = defineConfig({ collections: { entries, loaded } })

  it('has the fields of the interface', () => {
    expectTypeOf<InferDoc<typeof config, 'entries'>['words']>().toEqualTypeOf<number>()
    expectTypeOf<InferDoc<typeof config, 'entries'>['_meta']['id']>().toEqualTypeOf<string>()
    expectTypeOf<InferDoc<typeof config, 'loaded'>['related']>().toEqualTypeOf<Entry[]>()
    expectTypeOf<keyof InferIndex<typeof config, 'entries'>>().toEqualTypeOf<
      'title' | 'words' | 'related' | '_meta'
    >()
    expectTypeOf<DocumentOf<typeof entries>['words']>().toEqualTypeOf<number>()
  })
})

describe('the index type follows `index` and `heavy`', () => {
  // defineCollection returned the erased CollectionDefinition, so a literal
  // `index: ['title']` reached InferIndex as an optional `string[]`. InferIndex
  // only matched a required list, so every custom `index` and `heavy` was
  // ignored and the index was typed as the default. That type offered fields
  // the runtime had dropped, and hid ones it kept.
  const schema = z.object({ title: z.string(), tag: z.string(), content: z.string() })
  const files = { directory: 'content', include: '**/*.md' } as const
  const config = defineConfig({
    collections: {
      plain: defineCollection({ ...files, schema }),
      indexed: defineCollection({ ...files, schema, index: ['title'] }),
      bare: defineCollection({ ...files, schema, index: [] }),
      heavy: defineCollection({ ...files, schema, heavy: ['tag'] }),
      light: defineCollection({ ...files, schema, heavy: [] }),
      transformed: defineCollection({
        ...files,
        schema,
        index: ['title', 'slug'],
        transform: doc => ({ ...doc, slug: doc.title })
      }),
      inline: { ...files, schema, index: ['tag'] }
    }
  })
  type C = typeof config

  it('defaults to every field except content, html, mdx, body and raw', () => {
    expectTypeOf<keyof InferIndex<C, 'plain'>>().toEqualTypeOf<'_meta' | 'title' | 'tag'>()
  })

  it('narrows to a custom index list', () => {
    expectTypeOf<keyof InferIndex<C, 'indexed'>>().toEqualTypeOf<'_meta' | 'title'>()
    // An empty list is a list: the rows carry identity and nothing else.
    expectTypeOf<keyof InferIndex<C, 'bare'>>().toEqualTypeOf<'_meta'>()
    // Fields a transform adds can be indexed too.
    expectTypeOf<keyof InferIndex<C, 'transformed'>>().toEqualTypeOf<'_meta' | 'title' | 'slug'>()
    // A definition written inline in defineConfig already worked; keep it so.
    expectTypeOf<keyof InferIndex<C, 'inline'>>().toEqualTypeOf<'_meta' | 'tag'>()
  })

  it('replaces the default heavy list with a custom one', () => {
    expectTypeOf<keyof InferIndex<C, 'heavy'>>().toEqualTypeOf<'_meta' | 'title' | 'content'>()
    expectTypeOf<keyof InferIndex<C, 'light'>>().toEqualTypeOf<
      '_meta' | 'title' | 'tag' | 'content'
    >()
  })

  it('still places a definition in the config unchanged', () => {
    const posts = defineCollection({ ...files, schema, index: ['title'] })
    expectTypeOf(defineConfig({ collections: { posts } }).collections.posts).toEqualTypeOf(posts)
  })
})

describe('`_meta` is typed as what is emitted', () => {
  // Every document type claimed the full DocumentMeta. A document module never
  // carries `digest` (build-internal), and an index row carries only id, path,
  // slug and filePath. So `row._meta.fileName` and `doc._meta.digest`
  // compiled and read undefined.
  const config = defineConfig({
    collections: {
      posts: defineCollection({
        directory: 'content',
        include: '**/*.md',
        schema: z.object({ title: z.string(), summary: z.string().optional() })
      })
    }
  })
  type Post = InferDoc<typeof config, 'posts'>
  type PostIndex = InferIndex<typeof config, 'posts'>
  const posts = {} as Query<Post, keyof PostIndex>
  type Identity = 'id' | 'path' | 'slug' | 'filePath'

  it('gives a document everything but the digest', () => {
    expectTypeOf<keyof Post['_meta']>().toEqualTypeOf<Exclude<keyof DocumentMeta, 'digest'>>()
  })

  it('gives an index row identity only, however it is reached', () => {
    expectTypeOf<keyof PostIndex['_meta']>().toEqualTypeOf<Identity>()
    expectTypeOf<
      keyof (typeof posts.all extends () => (infer R)[] ? R : never)['_meta']
    >().toEqualTypeOf<Identity>()
    expectTypeOf(posts.first()).toEqualTypeOf<PostIndex | undefined>()
    posts.where(row => expectTypeOf<keyof typeof row._meta>().toEqualTypeOf<Identity>() || true)
    // groupBy keys are the index row's values. They were typed from the
    // document, so a `_meta` key offered fileName and read undefined.
    expectTypeOf<
      keyof (ReturnType<typeof posts.groupBy<'_meta'>> extends Map<infer G, unknown> ? G : never)
    >().toEqualTypeOf<Identity>()
    expectTypeOf(posts.groupBy('summary')).toEqualTypeOf<Map<string | undefined, PostIndex[]>>()
    // The full document is one load() away.
    expectTypeOf(posts.load('x')).resolves.toEqualTypeOf<Post>()
  })

  it('still hands a row to anything typed with the generated index type', () => {
    expectTypeOf(posts.all()).toEqualTypeOf<PostIndex[]>()
    // Optional fields stay optional through both mapped types.
    expectTypeOf<PostIndex['summary']>().toEqualTypeOf<string | undefined>()
    expectTypeOf<{ summary?: string }>().toExtend<Pick<PostIndex, 'summary'>>()
  })

  it('gives a bundle row the whole document, as its declaration is emitted', () => {
    // `bundle` writes whole documents into the index. emitTypes declares such
    // a collection exactly like this, so a row reads like the document.
    const inlined = {} as Query<Post, keyof Post, keyof Post, Post['_meta']>
    expectTypeOf(inlined.all()[0]!._meta).toEqualTypeOf<Post['_meta']>()
    expectTypeOf(inlined.all()[0]!._meta.fileName).toEqualTypeOf<string>()
    expectTypeOf<
      keyof (typeof inlined.first extends () => infer R ? NonNullable<R> : never)
    >().toEqualTypeOf<keyof Post>()
    inlined.where(row => expectTypeOf(row._meta).toEqualTypeOf<Post['_meta']>() || true)
    // A projection keeps the document's `_meta` too.
    expectTypeOf(inlined.select('_meta', 'title').all()[0]!._meta).toEqualTypeOf<Post['_meta']>()
    expectTypeOf(inlined.all()).toExtend<Post[]>()
    expectTypeOf(inlined.all()[0]!._meta).not.toHaveProperty('digest')
  })

  it('still fits the two-argument Query type a 1.2 project wrote for it', () => {
    // 1.2 declared a bundle collection `Query<Post, keyof PostIndex>`, and a
    // helper taking one was typed the same way. Its PostIndex is now Post. The
    // wider `_meta` must not make the generated query unassignable to that.
    const inlined = {} as Query<Post, keyof Post, keyof Post, Post['_meta']>
    expectTypeOf(inlined).toExtend<Query<Post, keyof Post>>()
    // The other way would promise `_meta` fields a `modules` row lacks.
    expectTypeOf({} as Query<Post, keyof Post>).not.toExtend<typeof inlined>()
  })
})

describe('projection and index keys are separate', () => {
  it('allows sorting and filtering on fields that were not selected', () => {
    type Post = {
      _meta: DocumentMeta
      title: string
      date: Date
      slug: string
      content: string
    }
    type Index = Omit<Post, 'content'>

    const posts = {} as import('../src/runtime/index.ts').Query<Post, keyof Index>

    // The whole point: select what you render, sort by something else.
    expectTypeOf(posts.select('title', 'slug').sortBy('date', 'desc').all()).toEqualTypeOf<
      Pick<Post, 'title' | 'slug'>[]
    >()
    expectTypeOf(posts.select('title').where({ date: new Date() }).all()).toEqualTypeOf<
      Pick<Post, 'title'>[]
    >()
    expectTypeOf(posts.select('title').groupBy('slug')).toEqualTypeOf<
      Map<string, Pick<Post, 'title'>[]>
    >()
  })
})

describe('draft', () => {
  const files = { directory: 'content', include: '**/*.md' }
  const schema = z.object({ title: z.string(), draft: z.boolean().optional() })

  it('is given the validated document, and its _meta without the digest', () => {
    defineCollection({
      ...files,
      schema,
      draft: doc => {
        expectTypeOf(doc.title).toEqualTypeOf<string>()
        expectTypeOf(doc._meta).toEqualTypeOf<Omit<DocumentMeta, 'digest'>>()
        return doc.draft
      }
    })
  })

  it('leaves the document type alone, with a transform or without', () => {
    const plain = defineCollection({ ...files, schema, draft: doc => doc.draft })
    expectTypeOf<DocumentOf<typeof plain>['title']>().toEqualTypeOf<string>()
    const made = defineCollection({
      ...files,
      schema,
      draft: doc => doc.draft,
      transform: doc => ({ length: doc.title.length })
    })
    expectTypeOf<DocumentOf<typeof made>['length']>().toEqualTypeOf<number>()
    // The container holds erased definitions; a narrower `draft` must still fit.
    defineConfig({ collections: { plain, made } })
  })

  it('rejects a misspelt field and an async answer', () => {
    // @ts-expect-error `drafted` is not a field of the schema
    defineCollection({ ...files, schema, draft: doc => doc.drafted })
    // @ts-expect-error a promise is not an answer
    defineCollection({ ...files, schema, draft: async doc => doc.draft === true })
  })
})
