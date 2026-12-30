---
'contentmap': patch
---

A failed request of `http()` does not print a credential of its URL that is percent-encoded, or one in a URL that is not complete, such as `/items?token=…`. Only the decoded value of a valid URL was masked.
