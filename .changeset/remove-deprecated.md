---
'contentmap': major
---

Removed, both deprecated since 1.3: `format: 'both'`, which wrote what `'modules'` writes, and the type aliases for names that 1.2 got wrong, such as `Releas` for `releases`.

**Upgrading:** use `format: 'modules'` or leave the option out, and import the type by its new name (`Release`).
