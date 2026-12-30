---
'contentmap': patch
---

When two files have one id, such as `a.md` and `a/index.md`, the first by path is now the one that is kept, on every build. In a dev session, an edit to one of them could turn the other into the document. The kept page could also be recorded with the references of its duplicate, so that after the duplicate was deleted, an edit to an author it embeds no longer reached it.
