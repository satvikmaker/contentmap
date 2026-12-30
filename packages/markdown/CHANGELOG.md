# @contentmap/markdown

## 2.0.0

### Major Changes

- a8ff1c7: Heading ids keep every letter of the word. In Hindi, Thai, Japanese and other scripts the marks that carry vowels were removed with the accents, so `## ガイド` got the id of another word, and a Hindi heading lost its vowels. Korean ids are written as typed. `snake_case` keeps its underscore, and an HTML tag in a heading no longer ends up in its id (`Press <kbd>Esc</kbd>` was `press-kbdesckbd`). Ids of other headings do not change.

  **Upgrading:** links to such headings from outside the site, and any you typed by hand, need the new id. A table of contents from `ctx.toc()` follows by itself.

- 2c8b336: Heading ids are made from what a reader sees. An entity, an HTML tag, a reference link or a link with brackets in its URL used to leave its markup in the id: `## Q&amp;A` was `qampa` and `## The [guide][ref]` was `the-guideref`.

  **Upgrading:** links to such headings from outside the site, and any you typed by hand, need the new id. A table of contents from `ctx.toc()` follows by itself.

### Patch Changes

- 2c8b336: Only headings that are on the page get an id. One inside a script's string, an `srcdoc`, a textarea or a comment was given one too, which could break the script, or take the id of the real heading after it.
- 2c8b336: A heading no longer gets an id that another heading was given by hand. With `<h2 id="intro">` on the page, `## Intro` is `intro-1`. Both were `intro`, so a link led to whichever came first.
- Updated dependencies [2c8b336]
- Updated dependencies [349ca5e]
- Updated dependencies [282db1f]
- Updated dependencies [130373c]
- Updated dependencies [3453bbf]
- Updated dependencies [c19624d]
- Updated dependencies [babbe59]
- Updated dependencies [1446afb]
- Updated dependencies [b6aa445]
- Updated dependencies [ddbfd2b]
- Updated dependencies [5cc9a8c]
- Updated dependencies [bbb7357]
- Updated dependencies [4cc04a6]
- Updated dependencies [03c55c1]
- Updated dependencies [a8ff1c7]
- Updated dependencies [66acb0b]
- Updated dependencies [2298c78]
- Updated dependencies [a1849f3]
- Updated dependencies [a031693]
- Updated dependencies [ff58189]
- Updated dependencies [ac1349c]
- Updated dependencies [29a30a4]
- Updated dependencies [aa106e9]
- Updated dependencies [eb80424]
- Updated dependencies [f02b32a]
- Updated dependencies [7aa6134]
- Updated dependencies [d238974]
- Updated dependencies [5bd161f]
- Updated dependencies [2c8b336]
- Updated dependencies [95b57ef]
- Updated dependencies [265ca3e]
- Updated dependencies [6733d19]
- Updated dependencies [5195b2a]
- Updated dependencies [7cde878]
- Updated dependencies [c4150de]
- Updated dependencies [a10c1c4]
- Updated dependencies [ba02990]
- Updated dependencies [0679347]
- Updated dependencies [eb80424]
- Updated dependencies [08f5f7d]
- Updated dependencies [a46af90]
- Updated dependencies [2187c1e]
- Updated dependencies [810be07]
  - contentmap@2.0.0

## 1.6.0

### Patch Changes

- be02807: - **image:** a photo with an EXIF rotation gets the width, height and placeholder a browser shows, instead of its sides swapped.
  - **markdown:** heading ids no longer depend on which page finished first when an extension is async, and an extension's own heading renderer is used.
  - **markdown, unified:** options changed between two `ctx.markdown({ renderer })` calls are noticed.
  - **shiki:** a fence's language matches in any case (` ```JSON `), and ` ```ansi ` is rendered.
- Updated dependencies [be02807]
- Updated dependencies [be02807]
- Updated dependencies [be02807]
- Updated dependencies [be02807]
  - contentmap@1.6.0

## 1.5.0

### Patch Changes

- Updated dependencies [c05751f]
- Updated dependencies [a47177b]
  - contentmap@1.5.0

## 1.4.2

### Patch Changes

- Updated dependencies
  - contentmap@1.4.2

## 1.4.1

### Patch Changes

- Updated dependencies [1c6b5b2]
  - contentmap@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [77d3362]
  - contentmap@1.4.0

## 1.3.0

### Minor Changes

- 0539fc1: `ctx.markdown({ renderer })` options reach the renderer.

  contentmap passes `renderer` to the renderer's `toHtml()` as its per-call options, and documents it that way, but `markdown()` and `unifiedRenderer()` read only the options they were configured with, so the option did nothing. Both now render that call with the given options over the configured ones, as `ctx.mdx(options)` does for MDX: `ctx.markdown({ renderer: { breaks: true } })` with `@contentmap/markdown`, `ctx.markdown({ renderer: { headingIds: false } })` with `@contentmap/unified`. An option the call gives replaces the configured one, so a list (`extensions`, `remarkPlugins`, `rehypePlugins`) given per call replaces the configured list. The same options object reused across documents builds its pipeline once. Anything other than an options object fails with a TypeError. `ctx.toc()`, `ctx.plain()` and the other helpers keep reading the configured render.

  The unified README now lists its options.

### Patch Changes

- f378299: `ctx.toc()` lists every heading the HTML has, with the same ids.

  The table of contents was built by a separate regex pass over the source, and the HTML by marked, and the two disagreed. Setext headings (`Title` over `===`) and headings inside blockquotes were missing from the TOC. A heading with inline code dropped the code: `` ## Install `contentmap` `` gave `install` in the TOC and `install-contentmap` on the heading, so the TOC link went nowhere. The renderer no longer has its own TOC pass. contentmap derives the TOC from the rendered HTML, so every entry and id matches what is on the page, duplicate numbering included.

  No two headings share an id any more. Repeats were numbered by counting the base slug alone, so `## Intro`, `## Intro`, `## Intro 1` gave the second and the third the same id, `intro-1`, and the TOC link for the third landed on the second. A numbered id is now skipped when a heading already has it, as github-slugger does: `intro`, `intro-1`, `intro-1-1`. Ids that did not collide are unchanged.

  A heading written as HTML (`<h2>Credits</h2>`) gets an id too, unless it has one. marked passes raw HTML through, so such a heading had none, and once the TOC came from the HTML it listed the heading with an id the page did not have. With `headingIds: false` raw HTML is left as written.

  The README no longer says `ctx.markdown()` takes a string, which it does not. It also no longer says every option is forwarded to marked: `markdown()` reads `gfm`, `breaks`, `headingIds` and `extensions`, and the README now lists those four.

- ed3e42e: Packages no longer ship sourcemaps, which were most of what they published. `contentmap` goes from 634.6 KB to 253.2 KB unpacked and `@contentmap/migrate` from 288.8 KB to 105.1 KB. The declaration maps pointed at `src/`, which was never published, so they could not resolve. The JavaScript in `dist/` is unminified ESM, so a stack trace into it stays readable without a map.

  Every package now names its author, Satvik Jagannath, in `package.json`, and the root `package.json` points at the right repository.

- Updated dependencies [6a6d738]
- Updated dependencies [14b0ece]
- Updated dependencies [ed3e42e]
- Updated dependencies [d0f19a5]
- Updated dependencies [f0f51d2]
  - contentmap@1.3.0

## 1.2.1

### Patch Changes

- Updated dependencies [a65f7b6]
  - contentmap@1.2.1

## 1.2.0

### Patch Changes

- Updated dependencies [276cd18]
  - contentmap@1.2.0

## 1.1.0

### Patch Changes

- Updated dependencies [07dce53]
- Updated dependencies [375b075]
- Updated dependencies [3e5a180]
- Updated dependencies [07dce53]
- Updated dependencies [abd668a]
  - contentmap@1.1.0

## 1.0.1

### Patch Changes

- Updated dependencies
  - contentmap@1.0.1

## 1.0.0

### Patch Changes

- Updated dependencies
  - contentmap@1.0.0

## 0.5.2

### Patch Changes

- Updated dependencies
  - contentmap@0.5.2

## 0.5.1

### Patch Changes

- Updated dependencies
  - contentmap@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies
  - contentmap@0.5.0

## 0.4.1

### Patch Changes

- Updated dependencies
  - contentmap@0.4.1

## 0.4.0

### Patch Changes

- Updated dependencies
  - contentmap@0.4.0

## 0.3.1

### Patch Changes

- Updated dependencies
  - contentmap@0.3.1

## 0.3.0

### Patch Changes

- Updated dependencies
  - contentmap@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies
  - contentmap@0.2.0

## 0.1.1

### Patch Changes

- Updated dependencies
  - contentmap@0.1.1

## 0.1.0

### Patch Changes

- Updated dependencies [feb9236]
  - contentmap@0.1.0
