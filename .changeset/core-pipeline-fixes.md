---
'contentmap': minor
---

Fixes across the build pipeline, the watcher, the CLI and remote collections, and a new `onSecretPattern` option.

**Some builds that passed before now fail.** Each was producing wrong output without saying so, and each error says what to change:

- `ctx.image()` without an image processor is now the build error the docs always described. It used to return a 0×0 image, so every `<img>` shipped with `width="0" height="0"`. Add `images: image()` from `@contentmap/image`, or use `ctx.asset()` where you only need the URL.
- A misspelt option value, such as `onValidationError: 'skpi'`, is an error with a did-you-mean. It used to behave like `skip`.
- An output directory that contains the project, the config or a content directory is refused. With `--clean` it deleted your content.
- `ctx.emitFile()` refuses a name that leaves the output directory, and two different assets written under one name are an error.

All four are described below.

**Deprecated:** `format: 'both'` will be removed in 2.0. It writes exactly what `'modules'` writes, and still builds that way, but now prints a `DeprecationWarning` (`CM_FORMAT_BOTH`) telling you to use `'modules'`, the default. The output does not change.

One change makes builds that failed before pass. Remote records are screened for credentials, and a string that merely looks like one, such as API documentation that says `Authorization: Bearer YOUR_API_TOKEN`, failed every build. It is now a `CM_SECRET_PATTERN` warning naming the record and field. The new `onSecretPattern` option chooses: `'warn'` (the default), `'ignore'`, or `'fail'` for the old behaviour. A value the build knows is secret still fails the build with a `SecretLeakError`:

- the value (8 characters or more) of an environment variable whose name looks secret: it contains `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`, `API_KEY`, `ACCESS_KEY` or `PRIVATE_KEY`, or has `AUTH` as a word;
- a credential `http()` sends: credential-like headers, the token after an `Authorization` scheme, a Basic password, a password or token in the URL. A custom loader can declare its own with the new `ctx.secret(value)`.

With it:

- Records are screened before anything is written, under `check` as well as `build`. Before, the screen ran as the remote cache was saved, after the output was written, and `check` passed what `build` refused.
- `AUTH` makes a variable secret only as a word of its own, and not in an address. `NEXTAUTH_URL=https://example.com` made every remote page that linked to the site fail as a leak.
- The CLI reports a `SecretLeakError` as an error with a hint, not as a crash with a code frame from contentmap's own code.
- A loader's credentials are redacted from its error messages.

Configuration and the CLI:

- An output directory that contains the project, the config or a content directory is refused, including under another spelling of the same directory (`Content` for `content` on macOS and Windows, or a symlink). Before, `--clean` could delete your content.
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
- `ctx.siblings()` and lookups within a document's own collection no longer hash the whole collection again on every call. A 4,000-document collection whose transform calls `ctx.siblings()` took 30 s to build and now takes about 1 s.
- Content in a hidden folder that the build reads, such as a collection in `.content/posts` or an `include` naming `.drafts/*.md`, is rebuilt when it changes. The watcher ignored every hidden folder.
- `ctx.cache()` results are recomputed after a dependency upgrade. The cache key now includes the nearest lockfile (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`, `bun.lockb`) at or above the project root. It is read once per process, so restart a watch session after an upgrade. Because `http()` re-maps its records when this key changes, the first build after an upgrade also refetches `http()` collections.

Documents and assets:

- Ids that differ only in case (`About`, `about`) no longer overwrite each other on macOS and Windows.
- Two different assets written under one name are an error, and a replaced asset of the same size is copied again.
- An image beside content that lives outside the project root, as in a monorepo app, is copied instead of refused.
- `ctx.emitFile()` refuses a name that leaves the output directory.
- `ctx.reference()` and `ctx.resolve()` work within a document's own collection (a page and its parent page) instead of reporting a cycle. There, as `ctx.siblings()` does, they return the schema-validated document from before the transform: the transformed one would make the collection depend on itself.
- The relative assets of loader documents resolve from the project root, not from the directory you ran the build in.
- A document named `__proto__` stays in the generated module map, and a field named `__proto__` (legal in JSON and YAML) stays a field in the output, the remote cache and `ctx.cache()` results instead of turning into the object's prototype.
- A folder whose name starts with two dots, such as `..drafts`, counts as inside its parent. Its images were refused as outside the project.
- An empty frontmatter block (`---` followed by `---`) is recognised.
- Collections of more than about 125,000 documents build, with or without `sort`, and `ctx.documents()` and `ctx.siblings()` can read them.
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

- `AnyDocument` and `DocumentOf<C>` no longer declare `_meta.digest`. The documents passed to `afterBuild`, `ctx.resolve()` and `ctx.documents()` never carried it, and now neither do those passed to `ctx.siblings()` and a `sort` comparator. Embedding `ctx.siblings()` wrote the digest into the generated modules.
- New: `UserConfig.onSecretPattern`, the `SecretPatternPolicy` and `ScreenOptions` types, the optional `LoaderContext.secret()`, and optional last parameters for `screenForSecrets(value, where, options?)` and `redactSecrets(text, known?)`.

On Windows, a path on another drive is no longer treated as inside the output directory.
