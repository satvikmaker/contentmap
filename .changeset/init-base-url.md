---
'contentmap': patch
---

`contentmap init` writes the `contentmap/generated` alias relative to the `baseUrl` of `tsconfig.json`, when it has one. With `"baseUrl": "./src"` the alias led to `src/.contentmap`, and the import was not found.
