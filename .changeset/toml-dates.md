---
'contentmap': patch
---

A date in TOML without a time zone, such as `date = 2026-01-02T03:04:05`, is written as one instant, in UTC, as the build saw it and as YAML does it. The generated module left the zone out, so the site showed another time in each time zone it ran in. A time on its own, `07:32:00`, became an invalid date.
