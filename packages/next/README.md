# @contentmap/next

The [Next.js](https://nextjs.org) integration for [contentmap](https://github.com/satvikmaker/contentmap). Works on **both Turbopack and webpack**.

## Install

```sh
npm i @contentmap/next
```

## Use

```ts
// next.config.ts
import type { NextConfig } from 'next'
import { withContentmap } from '@contentmap/next'

const nextConfig: NextConfig = {
  // your Next config
}

export default withContentmap(nextConfig)
```

A config written as a function, `withContentmap((phase, { defaultConfig }) => ({ … }))`, works the same way.

It composes with other config plugins in either order: `withMDX(withContentmap(nextConfig))` and `withContentmap(withMDX(nextConfig))` both make Next wait for the first content build.

Content builds once per `next build`, before the first compile, and watches in `next dev`. Next's worker processes and threads reuse that build instead of running it again. `contentmap.config.ts` is looked up next to `next.config`, so `next build apps/web` from a repository root finds it. Pass `root` to look somewhere else. A relative `root` or `config` starts from the directory of `next.config` too, whatever directory the command runs in.

## Turbopack

Turbopack has no plugin API, so `withContentmap` builds content before Next starts rather than from inside the bundler. The practical difference is none: output lands on disk either way, and `next dev` watches it.

Add the path alias to your `tsconfig.json` so imports resolve — `contentmap init` does this for you:

```json
{
  "compilerOptions": {
    "paths": { "contentmap/generated": ["./.contentmap"] }
  }
}
```

```ts
import { posts } from 'contentmap/generated'
```

## Options

Options go in the second argument, not in the Next config:

```ts
export default withContentmap(nextConfig, { root: '..', watch: false })
```

- `watch` rebuilds content on changes during `next dev`. Default `true`.
- `logging` prints a line per build. Default `true`.

Every [`BuilderOptions`](https://github.com/satvikmaker/contentmap#configuration) field is accepted too, such as `root`, `config` and `onValidationError`.

## Links

- [contentmap documentation](https://github.com/satvikmaker/contentmap#readme)
- [Report an issue](https://github.com/satvikmaker/contentmap/issues)

MIT
