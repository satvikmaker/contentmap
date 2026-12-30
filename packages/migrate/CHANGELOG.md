# @contentmap/migrate

## 2.0.0

### Patch Changes

- 2c8b336: Configs that migrated into something that did not build, or that lost something without a word in the report:

  - **All three tools:** options that arrive through a spread are followed, and one from another file is named in the report. A collection called `static`, `package` or another reserved word is renamed. A date left blank stays blank instead of becoming 1 January 1970.
  - **contentlayer:** resolvers get their dates as ISO strings, as before. A list of a document type is a list of references. A path worked out in code is kept. A field that could not be followed may be missing. The report names nested types that lose their `type`.
  - **velite:** `s.path()` is filled in, `removeIndex: false` included.
  - **content-collections:** a helper that reads `doc._meta` is handed it.
  - **velite and content-collections:** the report says that an unquoted YAML date is a `Date` here and was text there.

## 1.6.0

### Patch Changes

- be02807: 28 fixes to the configs it writes and what it reports.

  - **velite:** schemas are rewritten on the syntax tree, so a string or a parameter called `s` is left alone; `.extend()`, chains on `s.path()` and `s.isodate()`, `defineSchema`, `strict`, a plain exported object and every config extension are understood; and defaults and records are written so that zod 3 and 4 read them alike.
  - **contentlayer:** nested types that cannot be followed keep their data, mixed lists use the type field the config names, `_array` is taken out of resolvers, and a root `contentDirPath` does not read `node_modules`.
  - **content-collections:** `defineSingleton`'s `filePath` is read, `_meta.extension` keeps its value, a destructured document keeps its names, and custom parsers are reported.
  - **All three:** a singleton reaches `afterBuild` as one document, statements such as `dayjs.extend(utc)` come along, a config nothing was read from says so, and `--report` does not replace a file that is not a report.

## 1.5.0

## 1.4.2

## 1.4.1

## 1.4.0

## 1.3.0

### Patch Changes

- 1df7c8b: Fixes for configs the codemod migrated or reported wrongly:

  - `--out` and `--report` with an absolute path now write to that path. They were joined onto `--root`, so the files landed in a nested directory or the write failed.
  - A config written with `--out` into another directory gets `root` pointing back at the project, and the CLI says to build it with `--config`. Collection directories are read relative to the config file, so a config in `config/` looked for `config/content`, and the build found no documents without an error.
  - A config written for the original `contentlayer` package (imports from `contentlayer/source-files`) is now reported as contentlayer. The CLI said "Found a contentlayer2 config" and titled the report "Migrating from contentlayer2".
  - contentlayer's `onMissingOrIncompatibleData: 'skip-ignore'` now becomes `onValidationError: 'ignore'`. It was reported as having no equivalent, so the migrated build failed on the documents it was asked to skip. Any value contentlayer does not declare, such as `'skip'`, becomes `onValidationError: 'skip'`, since contentlayer2 runs it as `'skip-warn'`: it prints the problem and leaves the document out.
  - The report no longer says `useMDXComponent(post.body.code)` keeps working. It comes from `next-contentlayer2`, which the same run tells you to uninstall; the note now says to use `getMDXComponent` from `mdx-bundler/client` or `run()` from `@mdx-js/mdx` instead, and to install the one you pick: mdx-bundler came with contentlayer and goes with it.
  - contentlayer data types (`contentType: 'data'`) with no computed fields now get contentlayer's `type` field. The report said every document carried it, but no transform was generated to add it.
  - velite helpers inside a zod schema, such as `s.array(s.image())` or `s.object({ og: s.image() })`, now become their zod equivalents. They were renamed to `z.image()` and the like, which do not exist, so the migrated config threw on load, and the report said nothing.
  - The same goes for velite helpers outside the collection: in a schema fragment declared once and used by name (`const timestamps = s.object({ published: s.isodate() })`), and in a schema the codemod carries over whole, such as an `s.union([…])`. Each is reported, and its package is added to the install list.
  - A velite helper keeps the chain after it: `s.isodate().optional()` becomes `z.coerce.date().optional()`, not a required `z.coerce.date()`.
  - velite's `s.raw()` is filled from the body by a generated transform (`raw: ctx.body`). It became a `raw: z.string()` field that nothing filled, so every document failed on it.
  - velite's `s.unique()` stays a `z.string()` field instead of being dropped, and the report shows a check that works, using `ctx.siblings()`. The old hint, reading the collection with `ctx.documents()`, is a cycle the build aborts on.
  - A contentlayer reference to its own type (`of: Post` inside Post) now gets a hint that builds: look the id up in `await ctx.siblings()`. The general hint, `ctx.documents()`, is a cycle for a collection's own documents.
  - A content-collections schema written as a function, `schema: (z) => ({ … })`, now becomes the `z.object({ … })` it describes. It was copied unchanged, and contentmap cannot validate with a function, so the build failed while the report said nothing needed attention. With the default frontmatter parser it also gets `content: z.string()`, unless it declares `content` itself: the content-collections versions that took a function gave every document its body as `content` unasked, and contentmap passes only what the schema declares.
  - content-collections transforms are rewritten where contentmap's context behaves differently. A `_meta` destructured off the document (`({ _meta, ...doc }) => …`) is taken from the context, where contentmap puts it. `documents()` calls are awaited, since they return a promise here, and the transform becomes async if it was not. `cache(input, fn)` hands `input` to `fn` in the code itself, `() => (fn)(input)`, since contentmap calls `fn` with no arguments. All three used to fail at runtime.
  - The report describes contentmap's transform context accurately. It no longer says `cache()` has no equivalent, and it points `collection.documents()` at `siblings()`.
  - A content-collections transform that needed two of those rewrites at once, such as `(doc, { documents }) => … doc._meta.path …`, is no longer garbled. The second rewrite used positions from before the first, which produced `(doc, { doc, metauments })`, and turned a method that was not async, `transform(doc, context) { … }`, into `function ction (doc, context)`. Either way the migrated config did not parse.
  - Only the transform's own document has its `_meta` moved onto the context. `documents(authors).find(a => a._meta.path === doc.author)` reads another document's `_meta`, which contentmap's `documents()` still carry, but every `x._meta` was rewritten to the current document's, so the lookup silently matched nothing.
  - A content-collections transform named in the collection but declared elsewhere (`transform: withAuthor`) is reported as carried over unchanged, with the calls to change by hand. The report said its calls had been rewritten, which they had not, so the first build failed with `.find is not a function`.
  - The CLI refuses `--out` or `--report` pointing at the original config, even with `--force`, and `--out` and `--report` naming the same file. `--report velite.config.ts` replaced the original config with the notes, which then said the original was not modified.
  - `--out` and `--report` into a directory that does not exist yet create it. The write failed with ENOENT and a stack trace.
  - A config saved with Windows line endings (CRLF) is laid out as one saved with LF, and the result keeps CRLF. A field the codemod added, such as `content: z.string()`, landed on the line with the opening brace.
  - The `--config` path in the printed build command uses forward slashes on Windows too. Git Bash read `config\contentmap.config.ts` as `configcontentmap.config.ts`.

- ed3e42e: Packages no longer ship sourcemaps, which were most of what they published. `contentmap` goes from 634.6 KB to 253.2 KB unpacked and `@contentmap/migrate` from 288.8 KB to 105.1 KB. The declaration maps pointed at `src/`, which was never published, so they could not resolve. The JavaScript in `dist/` is unminified ESM, so a stack trace into it stays readable without a map.

  Every package now names its author, Satvik Jagannath, in `package.json`, and the root `package.json` points at the right repository.

## 1.2.1

## 1.2.0

## 1.1.0

### Minor Changes

- ba01089: Completion callbacks migrate now, instead of being reported as unsupported. contentlayer's `onSuccess(importData)`, velite's `complete(data)` and content-collections' per-collection `onSuccess(docs)` become contentmap's `afterBuild`, kept exactly as written and handed the argument they expected, rebuilt from contentmap's documents — so the tag counts and search index a contentlayer starter writes keep being written. velite's `prepare`, which ran before output and could change it, is reported with where each part belongs.
- ee9b7ce: The codemod now handles configs the way real projects write them. Pointed at a popular contentlayer2 starter, it silently dropped five of six computed fields and produced a config that did not compile. Both are fixed, and every pattern it got wrong now has a fixture that is migrated and built for real in CI.

  - Spreads and shorthands are followed — `computedFields: { ...shared }`, `computedFields,`, `fields: { ...common }` — and anything that cannot be followed is named in the report instead of dropped.
  - The imports, constants and functions that moved code uses are carried into the new config, with relative imports re-pointed when it is written somewhere else.
  - Collections are named with the `inflection` package contentlayer used, so `Authors` stays `authors` rather than becoming `authorses`, and `Person` becomes `people`.
  - The body is rebuilt the way contentlayer shaped it — `body.raw` plus `body.code` or `body.html` — with MDX wired to `@contentmap/mdx` and markdown to `@contentmap/unified`, using the same remark and rehype plugins.
  - A resolver that cannot be inlined is called as written with a contentlayer-shaped document, so it runs unchanged instead of becoming a TODO. `_id` now maps to `ctx.meta.filePath`, which is what it held.
  - Every date field that turns from an ISO string into a `Date` is reported, with the one-line change that keeps the string, and so is contentlayer's skip-on-invalid default.
  - `json` fields become `z.any()`, matching contentlayer's `any`; nested types become `z.object()`.

### Patch Changes

- c42343f: A content-collections transform that names its context anything but `ctx` now migrates correctly. Moving `_meta` from the document onto the context always spelled the context `ctx`, so a transform written `(document, context) => …` — which is how [svgl](https://github.com/pheralb/svgl) writes it — produced a config referencing a parameter that does not exist. It looked right and failed at the first build with `ctx is not defined`.
- 649efeb: Three more ways a migrated config could come out broken, all found by pointing the codemod at configs this repository did not write.

  A content-collections transform only had `_meta` moved onto its context correctly when it was an arrow function with a named second parameter. Written `async function (doc, context)`, or taking a destructured context like `(doc, { documents })`, the emitted config referenced a `ctx` that was never declared — the same failure the previous release fixed for one shape out of four. Every shape is handled now: a named context keeps its name, a destructured one gains `meta` alongside what it already had, and a transform declared elsewhere that reads `_meta` is reported rather than carried over silently.

  A transform written as a method — `transform(doc) { … }`, which content-collections accepts and this codemod has always read — was emitted as `transform: transform(doc) { … }`, which is not JavaScript. It becomes a function expression now. The gate that checks generated configs parse did not catch that, because all three configs it checked happened to write their transform the same way; it checks the other shapes too now.

  A contentlayer `computedFields` entry called `type` collided with the type name now written onto each document, producing an object literal with the same key twice. The name is left to whichever half of the config claims it.

  A velite `output` key with no contentmap equivalent is reported instead of being passed over — the block itself stopped being dropped last release, but an unknown key inside it would still have gone quietly.

- 2e61c75: Two things a real migration turned up.

  Documents now carry contentlayer's `type` field — `type: 'Blog'` — unless the schema claims that name itself. Migrating tailwind-nextjs-starter-blog produced a search index identical to contentlayer's in every field but this one, which its pages and its index both read.

  The CLI now names the framework integration to install, the packages the migration replaces, and the old config to delete once the build passes. All three were missing, and the last one is not cosmetic: `next build` type-checks the whole project, and the leftover `contentlayer.config.ts` failed it.

- ea36c3e: A velite config's `output` block is now carried over instead of dropped.

  It was never read at all, which is the one way "nothing is dropped silently" breaks: `data` decides where documents are written, and `assets`, `base` and `name` decide where copied files land and what URL they get. Every key has an exact equivalent — `data` is `output.dir`, `base` is `assetsBase`, `name` is `assetsName`, and `assets` and `clean` keep their names — down to the `[hash:6]` token, so it is converted rather than reported. An `output` that cannot be followed statically now says so.

- b9ac348: A migrated velite config now sets `onValidationError: 'warn'`, which is what velite was already doing.

  velite prints a schema violation as `info`, keeps the document and exits 0; contentmap fails the build. Migrating [neobrutalism-components](https://github.com/ekmas/neobrutalism-components) that difference turned a green build red over one description three characters past its own `.max(100)` — worth knowing about, but not as a broken build on the first run. The note that comes with it says how to tighten it back up once the content is clean.

## 1.0.1

## 1.0.0

## 0.5.2

## 0.5.1

## 0.5.0

## 0.4.1

## 0.4.0

## 0.3.1

## 0.3.0

## 0.2.0

## 0.1.1
