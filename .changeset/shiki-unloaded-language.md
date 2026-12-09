---
'@contentmap/shiki': patch
---

A fence in a language you did not load is plain text, as documented, whatever `defaultLanguage` is.

`defaultLanguage` is for a fence that names no language, but it was also given to fences naming a grammar that is not loaded. With `defaultLanguage: 'typescript'`, a ```mermaid block was highlighted as TypeScript. It now renders as plain text.

**Behaviour change:** with a `defaultLanguage` other than `'text'`, such fences are no longer highlighted in that language. With the default, nothing changes.

The README renders past "Fence metadata" again. A stray fence had turned the rest of the file into one code block. Its install-size figure is now the current 8.6 MB.
