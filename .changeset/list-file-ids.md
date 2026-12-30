---
'contentmap': major
---

A data file whose top level is a list always numbers its documents. A list of one gave the file's own id, so adding a second author renamed the first from `authors` to `authors[0]` and broke every reference to it.

**Upgrading:** where a reference names a document from a one-item list file, add `[0]`: `authors` becomes `authors[0]`. A broken reference fails the build and names the id.
