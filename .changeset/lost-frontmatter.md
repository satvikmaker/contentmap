---
'contentmap': major
---

Frontmatter that is not closed, or that begins below an empty line, is an error. It was taken for the text of the page, without a word: the fields were printed on it, and `draft: true` among them did not keep it from being published. A Markdown file may still begin with a rule; only one with a field on the very next line is read as frontmatter that was meant.

**Upgrading:** correct the files the build names. If one does begin with a rule and then a line such as `Note: …`, put an empty line between them.
