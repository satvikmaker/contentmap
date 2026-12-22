---
'@contentmap/migrate': patch
---

28 fixes to the configs it writes and what it reports.

- **velite:** schemas are rewritten on the syntax tree, so a string or a parameter called `s` is left alone; `.extend()`, chains on `s.path()` and `s.isodate()`, `defineSchema`, `strict`, a plain exported object and every config extension are understood; and defaults and records are written so that zod 3 and 4 read them alike.
- **contentlayer:** nested types that cannot be followed keep their data, mixed lists use the type field the config names, `_array` is taken out of resolvers, and a root `contentDirPath` does not read `node_modules`.
- **content-collections:** `defineSingleton`'s `filePath` is read, `_meta.extension` keeps its value, a destructured document keeps its names, and custom parsers are reported.
- **All three:** a singleton reaches `afterBuild` as one document, statements such as `dayjs.extend(utc)` come along, a config nothing was read from says so, and `--report` does not replace a file that is not a report.
