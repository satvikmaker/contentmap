---
'@contentmap/feed': minor
---

New package `@contentmap/feed`: RSS, Atom, JSON Feed, `sitemap.xml`, `llms.txt` and `llms-full.txt` from your collections, as `afterBuild` hooks.

- One function returns the items, typed by your config, and three feed formats come out of it.
- Links and images in a post's HTML are made absolute, so they work in a feed reader.
- The files are the same on every machine: nothing comes from the clock or the time zone.
- What a format requires, and a reader would trip over, is an error or a warning that names the page.
