# @contentmap/git

## 2.0.0

### Minor Changes

- 22ff54d: New package `@contentmap/git`: when each document was created and last updated, and by whom, read from git in a transform with `gitInfo(ctx)`. `gitHistory(ctx)` gives the commits.

  - Renames are followed, co-authors count, and `.mailmap` is applied.
  - The history is read once for all documents, not once for each.
  - In a shallow clone git claims its oldest commit made every file. Such a date is `undefined` here, never wrong, and a warning says how to fetch the rest. `onIncomplete: 'fail'` stops the build instead.
  - Email addresses are left out unless you ask for them.
