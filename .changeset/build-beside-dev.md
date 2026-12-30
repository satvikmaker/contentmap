---
'contentmap': patch
---

Running `contentmap build` while `contentmap dev` is running no longer removes the drafts from the dev session. The build rewrote the files without them, and the dev session did not notice that they had been replaced. It writes its own again with the next rebuild.
