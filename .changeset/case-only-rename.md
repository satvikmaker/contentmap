---
'contentmap': patch
---

Renaming a document or an image so that only the case changes, such as `about.md` to `About.md`, no longer deletes its output on macOS and Windows. The build wrote the new file over the old one, then removed it as a leftover, and reported success: the index imported a module that was not there, and the image was missing from the public folder.
