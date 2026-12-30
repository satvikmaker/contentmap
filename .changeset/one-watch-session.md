---
'contentmap': patch
---

`builder.close()` ends every watch session the builder started. Two calls of `builder.watch()` at the same time each started a watcher, and a session that was still starting was not known to `close()`. The one left over built again on every save and kept the process from ending. An abort of `signal` while the session starts now ends it too, and `builder.watch()` starts a new session when the last one's handle was closed, where it returned the closed handle and nothing was watched.
