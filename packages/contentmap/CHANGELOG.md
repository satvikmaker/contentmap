# contentmap

## 2.0.0

### Major Changes

- 3453bbf: `--outdir` and `--cache-dir` are relative to the directory the command runs in, as `--config` always was. Paths in the config are still relative to its root.

  **Upgrading:** only a command that runs from another directory than the config's is affected, such as `contentmap build -c apps/web/contentmap.config.ts -o .contentmap`. Write `-o apps/web/.contentmap`.

- bbb7357: `ctx.emitFile()` returns a path relative to the project root (`.contentmap/files/card.png`), with forward slashes on every system. It returned an absolute path, and a document that stored it carried a directory of the machine that built it.

  **Upgrading:** code that opens the file with the returned path needs `path.resolve(root, file)`, unless it runs in the project root.

- a8ff1c7: Heading ids keep every letter of the word. In Hindi, Thai, Japanese and other scripts the marks that carry vowels were removed with the accents, so `## ガイド` got the id of another word, and a Hindi heading lost its vowels. Korean ids are written as typed. `snake_case` keeps its underscore, and an HTML tag in a heading no longer ends up in its id (`Press <kbd>Esc</kbd>` was `press-kbdesckbd`). Ids of other headings do not change.

  **Upgrading:** links to such headings from outside the site, and any you typed by hand, need the new id. A table of contents from `ctx.toc()` follows by itself.

- ff58189: A syntax error in a `.jsonc` file is an error, with its line. What the parser could make of the file was used before: one that was cut off in the middle, or had a key without quotes, lost fields and the build passed. Comments and trailing commas are still fine.

  **Upgrading:** correct the files the build names. The usual mistakes are a missing comma and a key without double quotes.

- 29a30a4: A data file whose top level is a list always numbers its documents. A list of one gave the file's own id, so adding a second author renamed the first from `authors` to `authors[0]` and broke every reference to it.

  **Upgrading:** where a reference names a document from a one-item list file, add `[0]`: `authors` becomes `authors[0]`. A broken reference fails the build and names the id.

- eb80424: Frontmatter that is not closed, or that begins below an empty line, is an error. It was taken for the text of the page, without a word: the fields were printed on it, and `draft: true` among them did not keep it from being published. A Markdown file may still begin with a rule; only one with a field on the very next line is read as frontmatter that was meant.

  **Upgrading:** correct the files the build names. If one does begin with a rule and then a line such as `Note: …`, put an empty line between them.

- 6733d19: `http()` no longer sends a credential to another host when the server redirects there. `fetch` drops `Authorization` and `Cookie` by itself in that case, but a key in a header of its own, such as `X-Api-Key`, was passed on to whichever host the answer named.

  **Upgrading:** if an API you load from redirects to another host that needs the key, set `url` to that address.

- 5195b2a: Removed, both deprecated since 1.3: `format: 'both'`, which wrote what `'modules'` writes, and the type aliases for names that 1.2 got wrong, such as `Releas` for `releases`.

  **Upgrading:** use `format: 'modules'` or leave the option out, and import the type by its new name (`Release`).

- eb80424: The CLI refuses an argument it does not know, as it does a flag. It ignored them, so `pnpm build -- --drafts`, which hands on the `--` as well, built without the drafts and did not say so.

  **Upgrading:** remove what the message names. With pnpm, pass a flag without the `--`: `pnpm build --drafts`.

### Minor Changes

- ac1349c: New package `@contentmap/language-server`: completion, hover and checks for the frontmatter of Markdown and MDX files, from the schemas in your config, in any editor that speaks the Language Server Protocol. A VS Code extension around it is in `editors/vscode`.

  - It offers the fields a document does not have yet and the values a field accepts, and in an empty file the whole block with every required field.
  - It marks what the build would refuse or drop, as strictly as your `onValidationError` and `onUnknownField` say, and renames a misspelt field.
  - It never runs your config: each build now also writes `.contentmap/json-schema/schema-map.json`, which says which files each schema is for.

### Patch Changes

- 4a71447: A dev session follows a content folder that is replaced in one step, as `git checkout` or a sync tool can do. On Linux it went on watching the deleted one, so new files and edits were not seen until it was started again.
- 2c8b336: An async zod transform that throws fails its document, with the file named. It ended the whole process with a bare stack trace. Such transforms also run once for each document now, not twice.
- 349ca5e: Running `contentmap build` while `contentmap dev` is running no longer removes the drafts from the dev session. The build rewrote the files without them, and the dev session did not notice that they had been replaced. It writes its own again with the next rebuild.
- 282db1f: Renaming a document or an image so that only the case changes, such as `about.md` to `About.md`, no longer deletes its output on macOS and Windows. The build wrote the new file over the old one, then removed it as a leftover, and reported success: the index imported a module that was not there, and the image was missing from the public folder.
- 130373c: A transform that catches a failed `ctx.resolve()`, `ctx.resolveMany()` or `ctx.reference()` and shows a fallback now runs again when the document it asked for is added. In a dev session, the fallback stayed until the page itself was saved.
- c19624d: Editing a plain JavaScript, CommonJS or JSON file that the config imports, such as a `remark-plugin.js` or a `site.json`, now takes effect in a dev session. It logged "config changed, reloading" and rebuilt with the version from when the session began; only TypeScript imports were read again. A syntax error in such a file is reported now, too.
- babbe59: The JSON Schemas for editors describe a field that is converted first by what it accepts: `z.coerce.number()`, `z.preprocess()` and `.catch()`. zod describes the result, so an editor marked `rating: "5"` in a data file, which the build accepts, and called a field with a `.catch()` missing. The values of an enum are still offered.
- 1446afb: In a dev session, a record of a data file that failed because of something outside the file, such as a reference to a document that did not exist yet, is tried again once that changes. The file counted as built because its other records were, so the error stayed until the data file itself was saved.
- b6aa445: After a draft is deleted, a page that still refers to it is no longer told that the document "is a draft" and to publish it. In a dev session the first rebuild said so about a file that was gone.
- ddbfd2b: Errors point at the right place in more files:

  - A wrong `title` was shown at the first `title:` of any depth, such as `seo.title` above it or a line of text in a block scalar. An item of a YAML list could be shown at another item.
  - A syntax error in TOML frontmatter, in JSON frontmatter or in a `.json` file had no line. A wrong field in TOML frontmatter had none either.
  - The caret was too far left on a line with tabs, and on a very long line, such as a minified JSON file, the part it pointed at was not shown.

- 5cc9a8c: When two files have one id, such as `a.md` and `a/index.md`, the first by path is now the one that is kept, on every build. In a dev session, an edit to one of them could turn the other into the document. The kept page could also be recorded with the references of its duplicate, so that after the duplicate was deleted, an edit to an author it embeds no longer reached it.
- 4cc04a6: When an edited config imports a new file and cannot be loaded or built because of a mistake in it, correcting that file is enough in a dev session. The new file was not watched yet, so nothing happened until the config itself was saved again.
- 03c55c1: A request of `http()` that fails says why, for example `fetch failed: getaddrinfo ENOTFOUND api.example.com`. It said `fetch failed` for a wrong host name, a server that is not running and a bad certificate alike.
- 66acb0b: `contentmap init` writes the `contentmap/generated` alias relative to the `baseUrl` of `tsconfig.json`, when it has one. With `"baseUrl": "./src"` the alias led to `src/.contentmap`, and the import was not found.
- 2298c78: `contentmap init` leaves the comments of `tsconfig.json` alone. The file `tsc --init` writes has a line `// "paths": {}`, and the alias was put into it, which left a file that TypeScript and every bundler refused to read.
- a1849f3: A transform declared to return an `interface` gives the collection that type. The generated type was `never`, so nothing read from such a document compiled, and `ctx.resolve(posts, id)` fell back to a document of unknown fields. A `type` alias of the same shape worked.
- a031693: `contentmap build --json` and `check --json` print valid JSON when a config, a transform or a hook logs something. A `console.log` was printed to stdout before the report. It goes to stderr now.
- aa106e9: `loadAll()` on a collection with `format: 'bundle'` takes time in proportion to the number of documents. It read through the whole index for each one: 40,000 documents took almost three seconds, and take about ten milliseconds now. `load()` in a loop gains the same.
- f02b32a: An image or file that a document refers to and that does not exist is reported as `Asset not found relative to this document: ./cover.png`, with the place it was looked for, as the documentation says. It was the file system's own `ENOENT` with an absolute path. In a dev session, adding the file now builds the documents that wanted it, also when the file is outside the content folder or when the transform caught the error.
- 7aa6134: A path given with `--config` (or the `config` option) that is not a file is reported as `No contentmap config at …`. It was an `ENOENT` with a piece of contentmap's own source code.
- d238974: Files in `data-srcset`, `imagesrcset`, `xlink:href` and the `data` of an `<object>` are copied and rewritten like those in `src` and `srcset`.
- 5bd161f: `builder.close()` ends every watch session the builder started. Two calls of `builder.watch()` at the same time each started a watcher, and a session that was still starting was not known to `close()`. The one left over built again on every save and kept the process from ending. An abort of `signal` while the session starts now ends it too, and `builder.watch()` starts a new session when the last one's handle was closed, where it returned the closed handle and nothing was watched.
- 2c8b336: A heading no longer gets an id that another heading was given by hand. With `<h2 id="intro">` on the page, `## Intro` is `intro-1`. Both were `intro`, so a link led to whichever came first.
- 95b57ef: `http()` notices an edit inside a `Set` or `Map` that `data` returns. The record counted as unchanged, so the page kept its old values. A `BigInt` in `data` no longer fails the collection.
- 265ca3e: A failed request of `http()` does not print a credential of its URL that is percent-encoded, or one in a URL that is not complete, such as `/items?token=…`. Only the decoded value of a valid URL was masked.
- 7cde878: In a dev session, renaming a document without editing it left its old id in every page that lists the collection with `ctx.documents()`, and moving `a.md` to `a/index.md` left the old `_meta` in place, until the server was restarted.
- c4150de: A file saved while the first build of a dev session is still running is built. The session began to watch only after that build, so on a large site a page saved in its first seconds kept the old version until it was saved again. This applies to `contentmap dev` and to every integration, on Node, Bun and Deno.
- a10c1c4: The number of documents read, in the summary line and in `scanned`, no longer drops on a rebuild when a data file holds a record that was invalid or a draft.
- ba02990: A credential inside a `Set` or `Map` of a remote record stops the build, as one in a plain field does. The check did not look inside them, so the value was written to the output and to the remote cache.
- 0679347: `sortBy()` sorts correctly when a document has `NaN` or an invalid `Date` in the field. One such document left the others out of order. They now come last in either direction, as `null` and `undefined` do.
- 08f5f7d: A strict schema, such as `z.strictObject()`, `v.strictObject()` or an arktype with `'+': 'reject'`, does not have to declare `content`. contentmap adds the body to what it validates, so every Markdown file failed with `Unrecognized key: "content"`, a key that is not in the file. The body is still on `ctx.body`.
- a46af90: A date in TOML without a time zone, such as `date = 2026-01-02T03:04:05`, is written as one instant, in UTC, as the build saw it and as YAML does it. The generated module left the zone out, so the site showed another time in each time zone it ran in. A time on its own, `07:32:00`, became an invalid date.
- 2187c1e: The cache of `ctx.cache()` is read once per collection. Up to 64 documents start together, and each of them read and parsed the whole file. With a cache of 26 MB, a build that found everything cached used 1 GB of memory, and uses less than 400 MB now.
- 810be07: A dev session goes on watching a folder or file that was deleted and comes back, and one that was not there when it started. After a `git checkout` of a branch without the content folder and back, or when the folder was created after `contentmap dev`, no edit in it was noticed until the session was restarted. The same goes for the config, its imports and files named with `ctx.addWatchFile()`.

## 1.6.0

### Minor Changes

- be02807: Write a JSON Schema for every collection to `.contentmap/json-schema/<collection>.json`, so an editor completes and checks YAML and JSON data files as you type. It comes from your validator (zod 4.2, arktype 2.1.28, or later). `output.jsonSchema: false` turns it off.
- be02807: MDX documents get what Markdown ones have.

  - `ctx.plain()`, `ctx.excerpt()`, `ctx.toc()` and `ctx.readingTime()` read an `.mdx` document as compiled, after your plugins, instead of its source as Markdown. No import lines in excerpts, and the contents list has the ids `rehype-slug` gave. No `renderer` is needed.
  - `mdx({ assets: true })` copies the images and files a document refers to and points the page at the copies, with an image's width and height.
  - `mdx({ format: 'mdx' })` reads `.md` files as MDX, for content that keeps its components there.
  - With `compat: 'mdx-bundler'`, editing a component that a page imports rebuilds the page.
  - `minify` no longer escapes text outside ASCII, which made a Russian page 1.7 times its size.

  For a compiler of your own, `MdxCompiler.compile()` is handed an `MdxHost` as its third argument, and `toHtml()` is a new optional method.

- be02807: Warn about a config option that does not exist (`CM_UNKNOWN_OPTION`), with the option it looks like. Only your editor's type check said so before, so a misspelt option did nothing in silence.

### Patch Changes

- be02807: Builds that hung, crashed or wrote the wrong output:

  - Two collections that read each other through `Promise.all` are a `ReferenceCycleError` instead of a build that never ends.
  - A schema that throws, a value that cannot be written and a loader that returns the wrong shape are errors that name the document or the collection. Each ended the build with a stack trace.
  - A document with the id `index`, and collections called `index`, `modules`, `$posts` beside `_posts`, or a reserved word, no longer overwrite each other or generate code that does not parse.
  - A schema that turns a document into something other than an object is refused. A string was spread into one field per character.
  - The output of a renamed or removed collection is deleted.
  - Two documents that `ctx.emitFile()` one name are a warning.
  - Credentials are removed from what a loader logs, not only from its errors.

  Caching and watching:

  - `ctx.cache()` returns what was put into it, `Buffer`, `NaN` and dates included, and no longer mixes up two calls over one input, or inputs that differ only in a `Map`, `Set` or `RegExp`.
  - A document that references another by id is reused instead of rebuilt every time, and an embedded copy no longer goes out of date.
  - A transform that changes a loader's record no longer changes the remote cache.
  - `refreshContent()` without a list refetches every collection, as documented, and builds asked for at the same time take turns.
  - A response cut off half way counts as a failed request, so the cached copy is used.
  - After a failed rebuild, the files it was for are read again, and a file named with `ctx.addWatchFile()` by a document that failed is watched.
  - An import in the config that goes through a tsconfig path, `#subpath` or workspace package is followed.
  - `contentmap dev` survives an error from the file watcher.

  Reading content:

  - Plain text, excerpts and `ctx.toc()` leave out comments and attributes, decode named entities, and give every heading its own id.
  - Asset URLs with `%23`, entities or commas in them are found, and an `<img>` inside a comment or a script is left alone.
  - A misspelt `parser` is a config error, a custom parser's extension matches in any case, and a data file may start with a byte order mark.
  - A collection with a date in its schema gets suggestions for misspelt fields.
  - Images in a body are no longer decoded for a placeholder that nothing used.
  - `contentmap init` leaves an existing config, inherited `paths` and `.gitignore` entries alone.

## 1.5.0

### Minor Changes

- a47177b: Drafts and preview builds. Tell a collection which documents are drafts, with `draft: doc => doc.draft`, and every dev server includes them while every build leaves them out. No query, feed or search index has to filter them any more.

  - `--drafts` and `--no-drafts` override the default in `build`, `dev` and `check`. Every integration and `createBuilder()` take a `drafts` option that does the same, for preview deployments.
  - A draft that is left out is in no output, no `ctx.siblings()` or `ctx.documents()`, and no `afterBuild` hook. Its transform does not run, and what is unfinished in it does not fail the build.
  - A reference to a draft fails the build with a message that says so.
  - The build line counts drafts, `-v` names them, and `--json` and `BuildResult` have `drafts: { found, included }`.
  - `contentmap init` writes the option into the config it creates.

  Nothing changes for a collection without the option.

### Patch Changes

- c05751f: `contentmap dev` on Bun reloads the config when you edit it. It logged "config changed, reloading" and rebuilt with the config as it was when the process started, because Bun ignores the query that makes a module's URL new. 1.4.0 fixed this for the files a config imports, but not for the config itself.

## 1.4.2

### Patch Changes

- No change to the published code. The repository's own toolchain, which builds, tests and publishes these packages, moved to patched versions of its transitive dependencies, and `pnpm audit` reports no known vulnerabilities in it.

## 1.4.1

### Patch Changes

- 1c6b5b2: `astro build`, and any Vite build that bundles contentmap, no longer warns "The above dynamic import cannot be analyzed by Vite". The config loader imports your config by URL, and `@contentmap/search` imports the search engine you chose by name. Both are meant to be dynamic, and are now marked `/* @vite-ignore */`.

## 1.4.0

### Minor Changes

- 77d3362: Bun and Deno are supported, and CI tests both on every change.

  - `contentmap dev` on Bun reloads the edited version of a file the config imports. It logged "config changed, reloading" and rebuilt with the old code: the config loader's fallback handed the import back to Bun's module registry, which still held the old module.
  - `contentmap init` prints your package manager's commands instead of always `npm i` and `npx`: the one whose lockfile the project has, or else the one that started it. On Bun that is `bun add` and `bunx --bun contentmap build`; on Deno, `deno add npm:…` and `deno run -A npm:contentmap build`.
  - `contentmap init` adds `"contentmap/generated": "./.contentmap/index.js"` to the `imports` of an existing `deno.json` or `deno.jsonc`, because Deno does not read tsconfig paths. It reads dependencies from those `imports` too, so a Deno project with no `package.json` is not told to install what it already has, and its framework is detected.
  - `deno.lock` is part of the key `ctx.cache()` results are stored under, as the other lockfiles are, so upgrading a dependency in a Deno project invalidates them.

## 1.3.0

### Minor Changes

- 6a6d738: Fixes across the build pipeline, the watcher, the CLI and remote collections, and a new `onSecretPattern` option.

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

- f0f51d2: `builder.watch()`'s handle has a `classify(path)` method. It returns `'config'`, `'content'` or `undefined`: what an event on that path would do under `contentmap dev`. It applies the same rule as the watcher itself, including the files an `afterBuild` hook wrote, which only the builder knows. It is for a host that takes file events itself, as the Astro loader does with Astro's watcher.

### Patch Changes

- 14b0ece: Fixes to the query runtime and to the generated types.

  The query runtime is the code in `contentmap/runtime` that ships to the browser. It is now 795 bytes minified and gzipped, up from 684.

  - `all()` returns a new array. Without a `select()`, it returned the collection's own array, so `posts.all().sort(...)` or `posts.all().pop()` changed every later query on the page.
  - Dates compare by value. Before, `where({ date })` matched nothing, `groupBy('date')` gave every document its own group, and `sortBy('date', 'desc')` reversed the order of documents sharing a date.
  - `load('constructor')`, `load('toString')` and other `Object.prototype` names reject with "no document with id". They resolved to `undefined` or threw a `TypeError`.

  Generated types:

  - A collection whose `name` differs from its key in `collections` now has types. Every type for it was `never`.
  - The index type follows a collection's `index` or `heavy` list. That is `PostIndex`, and what `all()`, `first()`, `where()` and `groupBy()` return. Collections declared with `defineCollection` had both lists ignored and got the default index type. `index: []` now types as `_meta` only.
  - `_meta` lists only what is emitted. On an index row, and as a `groupBy('_meta')` key, it is `{ id, path, slug, filePath }`. On a loaded document it is everything except `digest`.
  - A collection built with `format: 'bundle'` (set in `output`, on the collection, or with `--format`) has whole documents in its index, and its rows are now typed that way: `PostIndex` is `Post`, with every field and the document's `_meta`, whatever `index` and `heavy` say. The `index`, `heavy` and `_meta` points above apply to `modules`, the default, and to `both`, which writes the same output as `modules`.
  - `AnyDocument` and `DocumentOf<C>`, what `afterBuild`'s `documents()` and a transform's `ctx.documents()`, `ctx.resolve()` and `ctx.resolveMany()` return, no longer declare `_meta.digest`. Those documents never carried it, and neither does a related document embedded in another.

  **Code that compiled before may stop compiling.** The old types promised fields that were not there, so this code read `undefined` at runtime:

  - Reading a field from an index row, or filtering or sorting on it, when the collection's `index` list leaves it out or its `heavy` list names it. `load(id)` returns the whole document.
  - Reading `fileName`, `directory`, `extension` or `digest` from an index row's `_meta`, or `digest` from a loaded document's `_meta`. Use `load(id)`, or derive the first three from `_meta.filePath`.
  - Reading `_meta.digest` from a document typed `AnyDocument` or `DocumentOf<C>`.

  One of those did hold a value: a `sort` comparator and `ctx.siblings()` still receive `_meta.digest`, typed `AnyDocument`. It is a build-internal hash of the source file, and the type no longer offers it there either.

  A `bundle` collection keeps everything its rows really carry. Only `digest` goes, which was never there. Two things change for one of those. A `PostIndex` built by hand, in a test or a story, now needs every field of the document. A helper whose parameter you typed `Query<Post, keyof PostIndex>` still accepts the collection, but that type describes a `modules` row, so reading `fileName`, `directory` or `extension` inside it stops compiling. Type the parameter `typeof posts` instead.

  Annotations that spelled out the old `_meta` stop compiling even where they only read real values: `const m: DocumentMeta = post._meta`, or a row typed `Pick<Post, keyof PostIndex>`, whose `_meta` is a document's. Use the generated types instead: `PostIndex` for a row, `PostIndex['_meta']` for its `_meta`, `Post['_meta']` for a document's.

- ed3e42e: Packages no longer ship sourcemaps, which were most of what they published. `contentmap` goes from 634.6 KB to 253.2 KB unpacked and `@contentmap/migrate` from 288.8 KB to 105.1 KB. The declaration maps pointed at `src/`, which was never published, so they could not resolve. The JavaScript in `dist/` is unminified ESM, so a stack trace into it stays readable without a map.

  Every package now names its author, Satvik Jagannath, in `package.json`, and the root `package.json` points at the right repository.

- d0f19a5: Generated type names are singularised correctly for names ending in "ses", "ies" and "ches". A `releases` collection was exported as `type Releas`, `cases` as `Cas`, `courses` as `Cours`, `series` as `Sery`, `movies` as `Movy` and `caches` as `Cach`; they are now `Release`, `Case`, `Course`, `Series`, `Movie` and `Cache`. Only the last word of a compound name is singularised, so `productReleases` becomes `ProductRelease`.

  The old name is still emitted as a deprecated alias of the new one, so code written against it keeps compiling and your editor points at the replacement. Found building contentmap's own website, whose release feed is a `releases` collection.

## 1.2.1

### Patch Changes

- a65f7b6: Ignore shared-watcher events outside the current collection and dependency paths, so unrelated application edits do not rebuild content.

## 1.2.0

### Minor Changes

- 276cd18: New package: `@contentmap/search` — Pagefind, Orama or MiniSearch built from your collections after every successful build.

  `fields` and `store` are separate options, and the difference is the point. A field in `fields` is tokenised into an inverted index, so the body is searchable and never travels; a field in `store` is copied into the payload so a hit can render. Storing a heavy field — `content`, `html`, `body` — warns, because that is the corpus, and the cost of shipping it does not show up until someone loads the page.

  Each engine is an optional peer, and each one gets the handling a hand-written hook usually misses. MiniSearch indexes are written as `{ options, index }`, because `loadJSON` must be handed the options the index was built with and drift between them fails quietly. Orama's projection is load-bearing, since it keeps whole documents and returns one per hit. Pagefind metadata is coerced to strings first — hand it a `Date` and the service throws `invalid type: integer 3, expected a string` and fails the build naming neither document nor field — and its bundle is written through `ctx.writeFile` rather than its own `writeFiles()`, so it keeps the byte-compare, the atomic write, and the watcher exemption that stops a dev build rebuilding on its own output.

  `collectionNameOf` is now exported from `contentmap`. The `afterBuild` context takes a `CollectionRef`, so any package built on it has to resolve one to a name the way the builder does — including a definition that never set a `name` of its own.

## 1.1.0

### Minor Changes

- 07dce53: `afterBuild` runs after every build that succeeds — the first, and each rebuild in watch mode — with every collection's documents in hand. It is the place for work that needs the whole corpus: a search index, a feed, tag counts.

  ```ts
  export default defineConfig({
    collections: { posts },
    afterBuild: async ctx => {
      const index = ctx.documents(posts).map(({ title, _meta }) => ({ title, path: _meta.path }))
      await ctx.writeFile('public/search.json', JSON.stringify(index))
    }
  })
  ```

  It runs inside the build, so `contentmap build`, `contentmap dev` and every framework integration run it the same way. `ctx.documents(posts)` keeps the collection's type. `ctx.writeFile` skips unchanged bytes, writes atomically, refuses a path outside the project, and is never mistaken by the watcher for a change. A hook that throws fails the build like any other error; hooks are skipped after a failed build and by `contentmap check`.

  `BuildFailedError` and `formatDiagnostics` are exported for integrations that need to fail a build, or report one, the way the CLI does.

- 3e5a180: `ctx.sourcePath` — the absolute path of the file a document was read from.

  `meta.filePath` is relative to the collection's directory, so a transform wanting to `stat` its own source, read a sibling file, or ask git about it had to rebuild the path from the configured directory and assume the build was running in the project root. Migrating [svgl](https://github.com/pheralb/svgl), whose transform reads file timestamps for `createdAt` and `updatedAt`, that assumption was the only awkward part of the config.

  Deliberately on the context rather than on `meta`: `meta` is serialized into every emitted document, and an absolute path there would write this machine's directory layout into generated output and make two checkouts disagree. It is `undefined` for a document that never came from a file — anything a `defineLoader` source or `http()` produced.

### Patch Changes

- 375b075: The generated directory now carries `{ "type": "module" }`. Every module in it is ESM, and without that marker Node parses one as CommonJS, fails, reparses it and warns `MODULE_TYPELESS_PACKAGE_JSON` — which anything importing the output from a project that is not itself `"type": "module"` sees on every build. Migrating a real blog surfaced it: its post-build feed script printed the warning twice per build.
- 07dce53: `ctx.documents(posts)` finds a collection whose definition never set `name`. `name` has been optional since 0.2 — it defaults to the key in `collections` — but a definition passed back to `documents()`, `resolve()` or `resolveMany()` was looked up by its own `name`, and failed with "Unknown collection" for a collection that plainly existed.
- abd668a: `ctx.addWatchFile('./relative/path')` resolves against the document's own directory. It resolved against the project root instead, so for any collection outside the root it watched a file that did not exist, and editing the real one never rebuilt the document.

## 1.0.1

### Patch Changes

- Rewrites the README. Code now comes before prose, the comparison numbers are framed as three concrete problems they solve rather than a wall of tables, and the FAQ is collapsible so the page can be scanned in one screen. Every figure was re-measured and every link and anchor checked.

## 1.0.0

### Major Changes

- 1.0. The API is frozen and contentmap follows semver from here.

  Every exported symbol of every package is recorded under `api/`, generated from the emitted declarations and checked in CI, so a signature change that nobody intended fails the build instead of reaching a release. `CONTRIBUTING.md` documents what each release kind may change and the deprecation policy for anything being removed.

  No behaviour changes in this release. The version number is the change: `0.x` says _no stability promise_, and that was a barrier to adoption rather than an accurate description of the codebase.

## 0.5.2

### Patch Changes

- Fixes two problems in `@contentmap/shiki`. A `defaultLanguage` that was not loaded crashed the build from inside Shiki against whichever document happened to have a bare fence; it is now rejected when the config loads, naming the fix. And fence metadata — `{1,3}`, `twoslash` — was discarded rather than passed to transformers, which made the `transformers` option far less useful than it looked. Metadata attached without a space, as VitePress writes it, is now read too.

## 0.5.1

### Patch Changes

- Corrects the cost breakdown in the `@contentmap/shiki` README. It claimed the install was "nearly all grammars and themes"; measuring shows data is 59% of the size but only 3 of 45 packages — the rest is the hast/unist HTML-tree machinery and the Oniguruma-to-RegExp translator.

## 0.5.0

### Minor Changes

- Adds `@contentmap/shiki`, syntax highlighting built on Shiki.

  Highlighting runs at build time using the same TextMate grammars and themes VS Code uses, so the browser receives coloured HTML and no highlighter. It is a marked extension, passed through the default renderer's existing `extensions` option, so neither package needs to know about the other.

  Supports a single theme or a light/dark pair — the pair emits CSS variables, so a page can switch without re-highlighting. A fence in a language that was not loaded renders as plain text rather than failing the build.

## 0.4.1

### Patch Changes

- Fixes the MDX compiler's `baseUrl` on Windows. It was built by hand-encoding the path, which turns a drive letter into `C%3A` and leaves relative imports inside an MDX document resolving against a base URL the platform does not recognise. Uses `node:url`'s `pathToFileURL` instead.

## 0.4.0

### Minor Changes

- Adds `@contentmap/mdx`, so MDX compiles rather than being a dead end.

  `ctx.mdx()` returns a JavaScript function body — the same string contentlayer's `body.code` and velite's `s.mdx()` produce — which `run()` from `@mdx-js/mdx` turns into a component with your own JSX runtime. JSX, component imports and value exports all survive.

  The compiler is a new extension point (`MdxCompiler`) rather than a `Renderer`, because MDX does not produce HTML. Core gains an interface and a memoised `ctx.mdx()`; the toolchain itself stays in its own package, where a project rendering plain markdown never installs it.

  `@contentmap/migrate` now points contentlayer and velite MDX collections at it instead of reporting them unsupported.

## 0.3.1

### Patch Changes

- Removes a dead documentation URL from an error message, narrows four exports that were never public, and makes the collision diagnostic name the file to rename. Adds a docs gate that checks the API names the README claims in prose, not only its code examples.

## 0.3.0

### Minor Changes

- Two documents can no longer be given the same output filename.

  Module names were produced by replacing every unsafe character with `__`, which is lossy: `a b` and `a+b` both became `a__b`, as did any pair of non-latin filenames, since the whole name collapses. Both documents then raced to write one path and the build died on a rename with an `ENOENT` naming a temp file — for filenames as ordinary as a space and a plus.

  A short digest of the id is now appended whenever sanitising changed anything other than a `/`, so nested documents keep their readable filenames and everything else is unique. An emit-time check reports the one residual case — a file literally named `a__b` beside a directory `a/` — instead of racing for the file.

  Temp files used during an atomic write also carry a counter, so two writes to the same path can no longer clobber each other's temp file.

## 0.2.0

### Minor Changes

- Stabilization release.

  - `defineConfig` now rejects options that do not exist. A bare generic constraint accepted any extra key, so a misspelled or wrong option compiled, was ignored, and failed later as something unrelated — which is how `renderers: [markdown()]` reached three READMEs when the option is `renderer`.
  - `name` is optional on a collection and defaults to its key in `collections`, matching what the resolver has always done.
  - Dynamic `import('./schema.ts')` in a config is now tracked as a dependency, so editing that file reloads the config in dev.
  - Fixed the renderer and image option names in the `@contentmap/markdown`, `@contentmap/unified` and `@contentmap/image` READMEs, and in the codemod's hint.

## 0.1.1

### Patch Changes

- Fix `@contentmap/migrate`'s CLI producing no output when invoked through its bin. The entrypoint was guarded on `import.meta.url === file://${process.argv[1]}`, and npm links a bin as a symlink, so the two never match — `npx @contentmap/migrate` did nothing at all.

## 0.1.0

### Minor Changes

- feb9236: First published release.

  A content layer that turns Markdown, JSON, YAML, TOML and remote sources into typed, per-document modules, with a CLI that works whether or not your bundler has a plugin API.

  - **Standard Schema validation** — zod, valibot, arktype and effect all work, and all four are tested for parity. A schema violation fails the build by default rather than being emitted and exiting 0
  - **Per-document emission** — reading an index does not pull the corpus into your bundle. Measured through a real webpack build: titles in the main chunk, bodies in lazy ones
  - **Typed projections** — `select` narrows the row type; `sortBy`, `where` and `groupBy` still reach the whole index, so you can render two fields and order by a third
  - **Assets and images** — dimensions at build time so pages stop jumping, plus thumbhash placeholders that need no client JavaScript
  - **Cross-collection references**, a persistent transform cache, remote sources with digest-keyed revalidation, and watch mode
  - **A migration codemod** — `npx @contentmap/migrate` converts a contentlayer2, velite or content-collections config and reports what needs a human
  - **Five framework adapters** — Vite (covering SvelteKit, SolidStart, Qwik, React Router, TanStack Start and Analog), Next on both Turbopack and webpack, Nuxt, Astro, and webpack/Rspack. Each is proven against its real toolchain by an example application in CI

  Nine packages, ten runtime dependencies, 7.0 MB installed. Every adapter is a convenience: `contentmap build` produces identical output, and CI diffs the two to keep that true.

  This is a 0.x release and carries no stability promise yet. The API is exercised by 257 tests and a CI matrix across Linux, macOS and Windows on Node 22 and 24, but it has not been through contact with real projects.
