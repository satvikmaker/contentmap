---
'contentmap': major
'@contentmap/markdown': major
---

Heading ids keep every letter of the word. In Hindi, Thai, Japanese and other scripts the marks that carry vowels were removed with the accents, so `## ガイド` got the id of another word, and a Hindi heading lost its vowels. Korean ids are written as typed. `snake_case` keeps its underscore, and an HTML tag in a heading no longer ends up in its id (`Press <kbd>Esc</kbd>` was `press-kbdesckbd`). Ids of other headings do not change.

**Upgrading:** links to such headings from outside the site, and any you typed by hand, need the new id. A table of contents from `ctx.toc()` follows by itself.
