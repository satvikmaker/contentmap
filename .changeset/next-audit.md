---
'@contentmap/next': patch
---

- `withContentmap()` takes a config that is a promise, from an async plugin. It dropped every setting in it.
- A `next.config` that several apps share is no longer taken for the project directory.
- Two apps built in one process with the same relative `config` are both built.
- `next dev` says when changed options need a restart.
