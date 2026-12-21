---
'contentmap': minor
---

Drafts and preview builds. Tell a collection which documents are drafts, with `draft: doc => doc.draft`, and every dev server includes them while every build leaves them out. No query, feed or search index has to filter them any more.

- `--drafts` and `--no-drafts` override the default in `build`, `dev` and `check`. Every integration and `createBuilder()` take a `drafts` option that does the same, for preview deployments.
- A draft that is left out is in no output, no `ctx.siblings()` or `ctx.documents()`, and no `afterBuild` hook. Its transform does not run, and what is unfinished in it does not fail the build.
- A reference to a draft fails the build with a message that says so.
- The build line counts drafts, `-v` names them, and `--json` and `BuildResult` have `drafts: { found, included }`.
- `contentmap init` writes the option into the config it creates.

Nothing changes for a collection without the option.
