---
'@contentmap/markdown': major
---

Heading ids are made from what a reader sees. An entity, an HTML tag, a reference link or a link with brackets in its URL used to leave its markup in the id: `## Q&amp;A` was `qampa` and `## The [guide][ref]` was `the-guideref`.

**Upgrading:** links to such headings from outside the site, and any you typed by hand, need the new id. A table of contents from `ctx.toc()` follows by itself.
