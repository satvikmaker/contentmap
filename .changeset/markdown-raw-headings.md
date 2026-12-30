---
'@contentmap/markdown': patch
---

Only headings that are on the page get an id. One inside a script's string, an `srcdoc`, a textarea or a comment was given one too, which could break the script, or take the id of the real heading after it.
