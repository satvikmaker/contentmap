---
'@contentmap/search': major
---

`orama()` no longer searches a field that is only in `store`. With `store: ['cover']`, typing "png" found every page with such a cover. `miniSearch()` and `pagefind()` never searched these.

**Upgrading:** list a field in `fields` as well if visitors should find pages by it. A stored field can still be filtered and sorted by.
