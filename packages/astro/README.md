# @contentmap/astro

An [Astro](https://astro.build) content-layer loader backed by [contentmap](https://github.com/satvikmaker/contentmap).

Astro 5 ships its own content layer. This package plugs contentmap into it as a loader, so you keep Astro's `getCollection()` API while contentmap does the parsing, validation and transforms — which means the same config and the same typed output as every other framework you target.

## Install

```sh
npm i @contentmap/astro
```

## Use

```ts
// src/content.config.ts
import { defineCollection } from 'astro:content'
import { contentmapLoader } from '@contentmap/astro'

export const collections = {
  posts: defineCollection({
    loader: contentmapLoader({ collection: 'posts' })
  })
}
```

```astro
---
import { getCollection } from 'astro:content'
const posts = await getCollection('posts')
---
```

In `astro dev` the loader listens on Astro's file watcher, as Astro's own `glob()` loader does. Adding, editing or removing a content file, editing `contentmap.config.ts`, or editing a file a transform named with `ctx.addWatchFile()`, rebuilds the content and updates the collection in Astro's store. What counts as a change is what `contentmap dev` rebuilds on: a hidden folder or `node_modules` counts only where the collection's `include` would read it. A content sync Astro starts itself, for example after `src/content.config.ts` changes, rebuilds too. An integration that calls Astro's `refreshContent({ context })`, from a CMS webhook for example, also has remote collections fetched again, whatever their `revalidate`, with `context` as the loader's `refreshContext`. `contentmap.config.ts` is looked up in Astro's project root. A relative `root` or `config` starts from there too, whatever directory the command runs in.

## Why use this rather than Astro's own loaders

Astro's built-in `glob()` loader is good. Use this one when you want a single content definition shared across more than one framework, or when you want contentmap's transforms, cross-collection references and asset pipeline behind Astro's API.

## Options

`collection` names the contentmap collection to expose. Every [`BuilderOptions`](https://github.com/satvikmaker/contentmap#configuration) field is also accepted.

## Links

- [contentmap documentation](https://github.com/satvikmaker/contentmap#readme)
- [Report an issue](https://github.com/satvikmaker/contentmap/issues)

MIT
