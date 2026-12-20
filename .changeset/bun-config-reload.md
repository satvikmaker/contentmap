---
'contentmap': patch
---

`contentmap dev` on Bun reloads the config when you edit it. It logged "config changed, reloading" and rebuilt with the config as it was when the process started, because Bun ignores the query that makes a module's URL new. 1.4.0 fixed this for the files a config imports, but not for the config itself.
