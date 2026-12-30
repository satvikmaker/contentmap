# @contentmap/webpack

The [webpack](https://webpack.js.org) and [Rspack](https://rspack.dev) plugin for [contentmap](https://github.com/satvikmaker/contentmap).

For Next.js, use [@contentmap/next](https://github.com/satvikmaker/contentmap/tree/main/packages/next) instead — it handles Turbopack too.

## Install

```sh
npm i @contentmap/webpack
```

## Use

```js
// webpack.config.js
const { ContentmapWebpackPlugin } = require('@contentmap/webpack')

module.exports = {
  plugins: [new ContentmapWebpackPlugin()]
}
```

The package is an ES module, which `require()` loads from Node 22.12. On 22.11, write the config as `webpack.config.mjs` and `import` the plugin.

Content builds before the first compilation. A build fails on invalid content, as `contentmap build` does; in watch mode (`--watch`, webpack-dev-server) the problem is reported instead and content rebuilds on change, whatever the `mode`. Rspack uses the same plugin — the hooks are compatible.

The plugin registers the `contentmap/generated` alias for you, because webpack does not read tsconfig paths. An alias you set yourself is never overwritten.

```js
import { posts } from 'contentmap/generated'
```

## Options

```js
new ContentmapWebpackPlugin({ config: 'contentmap.config.ts' })
```

Every [`BuilderOptions`](https://github.com/satvikmaker/contentmap#configuration) field is accepted.

The config is looked for in webpack's [`context`](https://webpack.js.org/configuration/entry-context/#context), then in the directory webpack was started in. A relative `config` starts from the same places. Set `root` to use another directory.

## Links

- [contentmap documentation](https://github.com/satvikmaker/contentmap#readme)
- [Report an issue](https://github.com/satvikmaker/contentmap/issues)

MIT
