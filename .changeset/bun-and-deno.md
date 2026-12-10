---
'contentmap': minor
---

Bun and Deno are supported, and CI tests both on every change.

- `contentmap dev` on Bun reloads the edited version of a file the config imports. It logged "config changed, reloading" and rebuilt with the old code: the config loader's fallback handed the import back to Bun's module registry, which still held the old module.
- `contentmap init` prints your package manager's commands instead of always `npm i` and `npx`: the one whose lockfile the project has, or else the one that started it. On Bun that is `bun add` and `bunx --bun contentmap build`; on Deno, `deno add npm:…` and `deno run -A npm:contentmap build`.
- `contentmap init` adds `"contentmap/generated": "./.contentmap/index.js"` to the `imports` of an existing `deno.json` or `deno.jsonc`, because Deno does not read tsconfig paths. It reads dependencies from those `imports` too, so a Deno project with no `package.json` is not told to install what it already has, and its framework is detected.
- `deno.lock` is part of the key `ctx.cache()` results are stored under, as the other lockfiles are, so upgrading a dependency in a Deno project invalidates them.
