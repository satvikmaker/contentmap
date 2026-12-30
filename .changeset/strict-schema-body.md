---
'contentmap': patch
---

A strict schema, such as `z.strictObject()`, `v.strictObject()` or an arktype with `'+': 'reject'`, does not have to declare `content`. contentmap adds the body to what it validates, so every Markdown file failed with `Unrecognized key: "content"`, a key that is not in the file. The body is still on `ctx.body`.
