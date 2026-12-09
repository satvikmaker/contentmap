---
'contentmap': patch
---

Fixes across the build pipeline, the watcher, the CLI and remote collections.

**Two changes may make a build that passed before fail.** Each one replaces silently wrong output with an error that says what to change:

- `ctx.image()` without an image processor is now the build error the docs always described. It used to return a 0×0 image, so every `<img>` shipped with `width="0" height="0"`. Add `images: image()` from `@contentmap/image`, or use `ctx.asset()` where you only need the URL.
- `format: 'both'` is deprecated and will be removed in 2.0. It writes exactly what `'modules'` writes, and still builds that way, but now prints a `DeprecationWarning` (`CM_FORMAT_BOTH`) telling you to use `'modules'`, the default. The output does not change.

Configuration and the CLI:

- An output directory that contains the project, the config or a content directory is refused. Before, `--clean` could delete your content.
- Misspelled values for `--format`, `--on-validation-error`, `onValidationError`, `onUnknownField`, `output.format`, `output.types` and a collection's `format` are errors with a did-you-mean. They used to behave like `skip`.
- A non-numeric `concurrency` or `readConcurrency` is an error, where it used to build nothing.
- `build` and `check` now print what `ctx.logger` and the builder log. `--verbose` adds debug messages, and `--silent` really prints errors only.
- A failed build suggests `--on-validation-error=skip` only when a validation error caused it. It used to suggest `warn` for every failure.
- `check --clean` no longer deletes the output, and `clean` says "nothing to clean" when that is true.
- A second `init` no longer asks you to add a path alias it already added.
- Loading `contentmap.config.ts` in a project whose package.json has no `"type"`, as in most Next.js apps, no longer prints Node's `MODULE_TYPELESS_PACKAGE_JSON` warning.

Incremental builds and watch mode:

- Editing a file that the config imports, at any depth, now reloads the edited code. Before, it logged a reload and kept running the old code.
- A dependency the config gains while you are watching also triggers reloads.
- Warnings and errors of unchanged documents are reported on every build, not only the first. A data file with one invalid record no longer passes on the next build.
- `output.clean` runs once per builder, so a watch rebuild keeps the `ctx.emitFile()` output of unchanged documents.
- Assets outside the collection directories are watched, and so are files named by `ctx.addWatchFile()` in loader collections.
- Late subscribers are replayed only the latest build, so a long watch session no longer grows in memory.

Documents and assets:

- Ids that differ only in case (`About`, `about`) no longer overwrite each other on macOS and Windows.
- Two different assets written under one name are an error, and a replaced asset of the same size is copied again.
- An image beside content that lives outside the project root, as in a monorepo app, is copied instead of refused.
- `ctx.emitFile()` refuses a name that leaves the output directory.
- `ctx.reference()` and `ctx.resolve()` work within a document's own collection (a page and its parent page) instead of reporting a cycle.
- The relative assets of loader documents resolve from the project root, not from the directory you ran the build in.
- A document named `__proto__` stays in the generated module map.
- An empty frontmatter block (`---` followed by `---`) is recognised.
- Collections of more than about 125,000 documents build, with or without `sort`.
- A problem in a file that two collections read is reported for each collection.
- The did-you-mean for an unknown field also considers optional fields the document left out. For a missing field it names the schema's field, not the typo.
- The diagnostics report gives every code a heading, and places a diagnostic without a file under its collection instead of "(unknown)".

Remote collections and caches:

- `http()` re-maps its records after a config change instead of serving records mapped by the old config.
- A `Date` in a remote snapshot is still a `Date` on the next build.
- A remote feed that was fetched but is empty still counts as a snapshot, so `--frozen` uses it.
- A numeric record id is used as a string. A record with no usable id is reported, where it used to crash the build.
- Cache files are written atomically, and a corrupt one produces a warning before it is rebuilt.

Types:

- `AnyDocument` and `DocumentOf<C>` no longer declare `_meta.digest`. The documents passed to `afterBuild`, `ctx.resolve()` and `ctx.documents()` never carried it.

On Windows, a path on another drive is no longer treated as inside the output directory.
