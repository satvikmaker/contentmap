---
'contentmap': patch
---

When an edited config imports a new file and cannot be loaded or built because of a mistake in it, correcting that file is enough in a dev session. The new file was not watched yet, so nothing happened until the config itself was saved again.
