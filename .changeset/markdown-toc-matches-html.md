---
'@contentmap/markdown': patch
---

`ctx.toc()` lists every heading the HTML has, with the same ids.

The table of contents was built by a separate regex pass over the source, and the HTML by marked, and the two disagreed. Setext headings (`Title` over `===`) and headings inside blockquotes were missing from the TOC. A heading with inline code dropped the code: `` ## Install `contentmap` `` gave `install` in the TOC and `install-contentmap` on the heading, so the TOC link went nowhere. The renderer no longer has its own TOC pass. contentmap derives the TOC from the rendered HTML, so every entry and id matches what is on the page, duplicate numbering included.

No two headings share an id any more. Repeats were numbered by counting the base slug alone, so `## Intro`, `## Intro`, `## Intro 1` gave the second and the third the same id, `intro-1`, and the TOC link for the third landed on the second. A numbered id is now skipped when a heading already has it, as github-slugger does: `intro`, `intro-1`, `intro-1-1`. Ids that did not collide are unchanged.

The README no longer says `ctx.markdown()` takes a string, which it does not. It also no longer says every option is forwarded to marked: `markdown()` reads `gfm`, `breaks`, `headingIds` and `extensions`, and the README now lists those four.
