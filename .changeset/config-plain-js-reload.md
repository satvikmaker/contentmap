---
'contentmap': patch
---

Editing a plain JavaScript, CommonJS or JSON file that the config imports, such as a `remark-plugin.js` or a `site.json`, now takes effect in a dev session. It logged "config changed, reloading" and rebuilt with the version from when the session began; only TypeScript imports were read again. A syntax error in such a file is reported now, too.
