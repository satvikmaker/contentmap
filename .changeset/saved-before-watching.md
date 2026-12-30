---
'contentmap': patch
---

A file saved while the first build of a dev session is still running is built. The session began to watch only after that build, so on a large site a page saved in its first seconds kept the old version until it was saved again. This applies to `contentmap dev` and to every integration, on Node, Bun and Deno.
