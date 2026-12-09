---
'@contentmap/vite': patch
---

Fixes for the Vite plugin:

- The README says what a content change does in dev: the generated modules are invalidated and the page does a full reload. It said the plugin "triggers HMR", which would mean client state survives the change, and it does not.
