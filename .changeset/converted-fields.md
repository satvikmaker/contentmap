---
'contentmap': patch
---

The JSON Schemas for editors describe a field that is converted first by what it accepts: `z.coerce.number()`, `z.preprocess()` and `.catch()`. zod describes the result, so an editor marked `rating: "5"` in a data file, which the build accepts, and called a field with a `.catch()` missing. The values of an enum are still offered.
