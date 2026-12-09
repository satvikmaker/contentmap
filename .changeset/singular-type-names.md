---
'contentmap': patch
---

Generated type names are singularised correctly for names ending in "ses", "ies" and "ches". A `releases` collection was exported as `type Releas`, `cases` as `Cas`, `courses` as `Cours`, `series` as `Sery`, `movies` as `Movy` and `caches` as `Cach`; they are now `Release`, `Case`, `Course`, `Series`, `Movie` and `Cache`. Only the last word of a compound name is singularised, so `productReleases` becomes `ProductRelease`.

The old name is still emitted as a deprecated alias of the new one, so code written against it keeps compiling and your editor points at the replacement. Found building contentmap's own website, whose release feed is a `releases` collection.
