---
'contentmap': patch
---

An image or file that a document refers to and that does not exist is reported as `Asset not found relative to this document: ./cover.png`, with the place it was looked for, as the documentation says. It was the file system's own `ENOENT` with an absolute path. In a dev session, adding the file now builds the documents that wanted it, also when the file is outside the content folder or when the transform caught the error.
