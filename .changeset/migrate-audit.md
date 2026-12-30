---
'@contentmap/migrate': patch
---

Configs that migrated into something that did not build, or that lost something without a word in the report:

- **All three tools:** options that arrive through a spread are followed, and one from another file is named in the report. A collection called `static`, `package` or another reserved word is renamed. A date left blank stays blank instead of becoming 1 January 1970.
- **contentlayer:** resolvers get their dates as ISO strings, as before. A list of a document type is a list of references. A path worked out in code is kept. A field that could not be followed may be missing. The report names nested types that lose their `type`.
- **velite:** `s.path()` is filled in, `removeIndex: false` included.
- **content-collections:** a helper that reads `doc._meta` is handed it.
- **velite and content-collections:** the report says that an unquoted YAML date is a `Date` here and was text there.
