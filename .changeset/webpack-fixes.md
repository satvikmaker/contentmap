---
'@contentmap/webpack': patch
---

Fixes for the webpack and Rspack plugin:

- The README's CommonJS example works. `const ContentmapWebpackPlugin = require('@contentmap/webpack')` gets the module namespace, so `new` on it threw "is not a constructor". It is now `const { ContentmapWebpackPlugin } = require('@contentmap/webpack')`.
