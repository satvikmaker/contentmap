---
'@contentmap/image': patch
'@contentmap/markdown': patch
'@contentmap/unified': patch
'@contentmap/shiki': patch
---

- **image:** a photo with an EXIF rotation gets the width, height and placeholder a browser shows, instead of its sides swapped.
- **markdown:** heading ids no longer depend on which page finished first when an extension is async, and an extension's own heading renderer is used.
- **markdown, unified:** options changed between two `ctx.markdown({ renderer })` calls are noticed.
- **shiki:** a fence's language matches in any case (` ```JSON `), and ` ```ansi ` is rendered.
