---
'contentmap': major
---

The CLI refuses an argument it does not know, as it does a flag. It ignored them, so `pnpm build -- --drafts`, which hands on the `--` as well, built without the drafts and did not say so.

**Upgrading:** remove what the message names. With pnpm, pass a flag without the `--`: `pnpm build --drafts`.
