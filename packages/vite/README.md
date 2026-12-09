# @contentmap/vite

The [Vite](https://vite.dev) plugin for [contentmap](https://github.com/satvikmaker/contentmap).

One plugin covers **Vite, SvelteKit, SolidStart, Qwik, React Router, TanStack Start and Analog** — they all build on Vite, so they all take the same integration.

## Install

```sh
npm i @contentmap/vite
```

## Use

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import contentmap from '@contentmap/vite'

export default defineConfig({
  plugins: [contentmap()]
})
```

Content builds before Vite resolves the first module and rebuilds on change in dev. After a rebuild the generated modules are invalidated and the page does a full reload (SSR runners re-run too). It is not hot module replacement, so client state is not preserved. The `contentmap/generated` alias is registered for you.

```ts
import { posts } from 'contentmap/generated'
```

## Options

Every [`BuilderOptions`](https://github.com/satvikmaker/contentmap#configuration) field is accepted — `config`, `outDir`, `concurrency`, `onValidationError` and the rest.

`contentmap.config.ts` is looked up in Vite's `root`, and only there. If your Vite config sets `root: 'src'` and the contentmap config sits beside `vite.config.ts`, point the plugin at it: `contentmap({ root: '.' })`, resolved from the directory Vite is started in, or `contentmap({ config: '/absolute/path/contentmap.config.ts' })`.

## Note

This plugin is a convenience, not a requirement. It runs the same builder as the `contentmap` CLI and produces byte-identical output — a CI job diffs the two to keep that true. If you would rather run `contentmap build` yourself, nothing is lost.

## Links

- [contentmap documentation](https://github.com/satvikmaker/contentmap#readme)
- [Report an issue](https://github.com/satvikmaker/contentmap/issues)

MIT
