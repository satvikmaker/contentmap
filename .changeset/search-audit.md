---
'@contentmap/search': patch
---

- `orama()` takes a field whose values differ in type, such as `version: 2` in one file and `version: 2.1.0` in another. It failed the build.
- A field that holds an object is left out with a warning that names it. MiniSearch indexed it as "[object Object]", and Pagefind dropped it without a word.
- A Pagefind result links to the right page when the file name has a `#`, `%` or `?` in it.
