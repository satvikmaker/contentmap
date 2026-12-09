---
'@contentmap/webpack': patch
---

Fixes for the webpack and Rspack plugin:

- The README's CommonJS example works. `const ContentmapWebpackPlugin = require('@contentmap/webpack')` gets the module namespace, so `new` on it threw "is not a constructor". It is now `const { ContentmapWebpackPlugin } = require('@contentmap/webpack')`.
- Whether the plugin watches, and whether invalid content fails the build, now follows webpack's watch mode (`--watch`, webpack-dev-server), not `mode`. `webpack --mode development` passed invalid content with exit 0, and `webpack --watch --mode production` never rebuilt.
- Warnings show. A build and each rebuild in watch mode print the build's warnings, such as a misspelt frontmatter key, in the same format as `contentmap build`. They were printed only when there were errors.
