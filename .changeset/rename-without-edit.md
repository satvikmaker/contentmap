---
'contentmap': patch
---

In a dev session, renaming a document without editing it left its old id in every page that lists the collection with `ctx.documents()`, and moving `a.md` to `a/index.md` left the old `_meta` in place, until the server was restarted.
