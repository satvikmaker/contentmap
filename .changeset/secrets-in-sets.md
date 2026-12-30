---
'contentmap': patch
---

A credential inside a `Set` or `Map` of a remote record stops the build, as one in a plain field does. The check did not look inside them, so the value was written to the output and to the remote cache.
