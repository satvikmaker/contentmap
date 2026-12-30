---
'contentmap': major
---

A syntax error in a `.jsonc` file is an error, with its line. What the parser could make of the file was used before: one that was cut off in the middle, or had a key without quotes, lost fields and the build passed. Comments and trailing commas are still fine.

**Upgrading:** correct the files the build names. The usual mistakes are a missing comma and a key without double quotes.
