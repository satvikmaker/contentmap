# @contentmap/image

Image dimensions and [thumbhash](https://github.com/evanw/thumbhash) placeholders for [contentmap](https://github.com/satvikmaker/contentmap).

Reading dimensions at build time is what lets you set `width` and `height` on every `<img>`, which is the difference between a page that settles and a page that jumps while it loads.

## Install

```sh
npm i @contentmap/image
```

## Use

```ts
import { defineConfig, defineCollection } from 'contentmap'
import { image } from '@contentmap/image'
import { z } from 'zod'

export default defineConfig({
  images: image(),
  collections: {
    posts: defineCollection({
      directory: 'content/posts',
      include: '**/*.md',
      schema: z.object({ title: z.string(), cover: z.string() }),
      transform: async (doc, ctx) => ({
        ...doc,
        cover: await ctx.image(doc.cover)
      })
    })
  }
})
```

`ctx.image()` copies the file into the output, hashes the name for cache-busting, and returns:

```ts
{
  src: '/_content/cover-a1b2c3d4.png',
  size: 48123,
  width: 1200,
  height: 630,
  format: 'png',
  aspectRatio: 1.905,
  placeholder: 'data:image/png;base64,…',
  color: '#8a6f5c'
}
```

The URL follows the core `output.assetsBase` (default `/_content/`) and `output.assetsName` (default `[name]-[hash:8].[ext]`) options. Images in a Markdown body get `width` and `height` on their `<img>`, not a placeholder.

## Placeholders

Dimensions come from [image-size](https://github.com/image-size/image-size), which reads headers only — it does not decode the image. A photo stored on its side, as phones store portrait ones, is measured and blurred the way a browser shows it.

Placeholders need pixels, so they use [sharp](https://sharp.pixelplumbing.com), which is an **optional dependency** of this package: npm, pnpm and yarn install it along with `@contentmap/image`. It is missing only when you install with `--omit=optional` (or `--no-optional`) or sharp has no prebuilt binary for the platform. Then you still get `src`, `size`, `width`, `height`, `format` and `aspectRatio`, and `placeholder` and `color` are absent; the build does not fail. To go without placeholders on purpose, pass `image({ placeholder: false })`.

A thumbhash placeholder is a 21-byte hash, expanded at build time into a PNG data URL of a few kilobytes, so the client needs no decoder. `sampleSize` (a whole number from 1 to 100, default 100) is the longest edge of the copy the hash is taken from.

A field that holds an image is carried in the collection's index like any other field, data URL included. For a list of many documents with covers, list the field in the collection's `heavy` option to keep it in the per-document module (`heavy` replaces the default list, so repeat it: `heavy: ['content', 'html', 'mdx', 'body', 'raw', 'cover']`), or turn placeholders off.

## Links

- [contentmap documentation](https://github.com/satvikmaker/contentmap#readme)
- [Report an issue](https://github.com/satvikmaker/contentmap/issues)

MIT
