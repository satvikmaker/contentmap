---
'@contentmap/next': major
'@contentmap/nuxt': major
'@contentmap/astro': major
---

A relative `root` or `config` starts from the project's directory: that of `next.config`, Nuxt's `rootDir` or Astro's `root`. It started from the directory the command ran in, so `next build apps/web` failed from the root of a monorepo, or built other content. (Nuxt did this for `root` only.)

**Upgrading:** only a relative path combined with a command run from elsewhere is affected. Most such options can go, because the project's directory is the default.
