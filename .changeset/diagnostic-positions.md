---
'contentmap': patch
---

Errors point at the right place in more files:

- A wrong `title` was shown at the first `title:` of any depth, such as `seo.title` above it or a line of text in a block scalar. An item of a YAML list could be shown at another item.
- A syntax error in TOML frontmatter, in JSON frontmatter or in a `.json` file had no line. A wrong field in TOML frontmatter had none either.
- The caret was too far left on a line with tabs, and on a very long line, such as a minified JSON file, the part it pointed at was not shown.
