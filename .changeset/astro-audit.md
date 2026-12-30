---
'@contentmap/astro': patch
---

- Two Astro collections can be made from one of contentmap's, and both follow edits.
- A document that Astro's `schema` rejects no longer empties the collection in `astro dev`.
- Astro's `refreshContent()` fetches remote collections again within their `revalidate` time, and passes its context on.
- `astro dev` starts while a CMS is down, and picks the content up when it is back.
- A `z.bigint()` field no longer fails `astro build`.
