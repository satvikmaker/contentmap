---
'@contentmap/search': minor
---

- `orama({ language: 'german' })` for content that is not in English, whose words Orama otherwise splits at every letter English does not have.
- A field that no document has is a warning, in every engine.
- Orama indexes dotted fields such as `_meta.path`, and no longer matches every document when a query is the collection's name. A search that asks for `properties: ['id']` is now refused by Orama: add `_meta.path` to `fields` instead.
- Pagefind files that an earlier build left behind are deleted, so an edited or unpublished page is not still served.
- MiniSearch indexes a date in UTC rather than in the build machine's time zone. Needs MiniSearch 7.2.
