---
'contentmap': major
---

`ctx.emitFile()` returns a path relative to the project root (`.contentmap/files/card.png`), with forward slashes on every system. It returned an absolute path, and a document that stored it carried a directory of the machine that built it.

**Upgrading:** code that opens the file with the returned path needs `path.resolve(root, file)`, unless it runs in the project root.
