---
'contentmap': patch
---

A dev session goes on watching a folder or file that was deleted and comes back, and one that was not there when it started. After a `git checkout` of a branch without the content folder and back, or when the folder was created after `contentmap dev`, no edit in it was noticed until the session was restarted. The same goes for the config, its imports and files named with `ctx.addWatchFile()`.
