---
'contentmap': patch
---

Builds that hung, crashed or wrote the wrong output:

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
