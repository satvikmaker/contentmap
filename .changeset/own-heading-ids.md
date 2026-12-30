---
'contentmap': patch
'@contentmap/markdown': patch
'@contentmap/unified': patch
---

A heading no longer gets an id that another heading was given by hand. With `<h2 id="intro">` on the page, `## Intro` is `intro-1`. Both were `intro`, so a link led to whichever came first.
