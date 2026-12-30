---
'contentmap': patch
---

`contentmap init` leaves the comments of `tsconfig.json` alone. The file `tsc --init` writes has a line `// "paths": {}`, and the alias was put into it, which left a file that TypeScript and every bundler refused to read.
