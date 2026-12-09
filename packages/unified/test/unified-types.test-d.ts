import { describe, it } from 'vitest'
import rehypeRaw from 'rehype-raw'
import rehypeSlug from 'rehype-slug'
import remarkGfm from 'remark-gfm'
import { unifiedRenderer } from '../src/index.ts'

/**
 * Published remark and rehype plugins are typed against their own tree: a
 * rehype plugin's transformer takes a hast `Root`. `UnifiedPlugin` was
 * unified's bare `Plugin`, whose transformer takes any `Node`, so every typed
 * rehype plugin failed to compile in `rehypePlugins` — the README's example
 * among them. The docs check typed plugins as `any`, which is how it shipped.
 */
describe('UnifiedPlugin against published plugins', () => {
  it('accepts a typed plugin on its own', () => {
    unifiedRenderer({ remarkPlugins: [remarkGfm], rehypePlugins: [rehypeSlug, rehypeRaw] })
  })

  it('accepts a typed plugin with its options', () => {
    unifiedRenderer({
      remarkPlugins: [[remarkGfm, { singleTilde: false }]],
      rehypePlugins: [[rehypeSlug, { prefix: 'h-' }]]
    })
  })

  it('still rejects what is not a plugin', () => {
    // @ts-expect-error a string is not a plugin
    unifiedRenderer({ rehypePlugins: ['rehype-slug'] })
  })
})
