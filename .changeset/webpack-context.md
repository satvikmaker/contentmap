---
'@contentmap/webpack': major
---

The plugin looks for the contentmap config in webpack's `context` first, then in the current directory. `webpack -c apps/web/webpack.config.js` run from the root of a monorepo found no config, or the root's own.

**Upgrading:** if both directories have a contentmap config, the one in `context` is used now. Set `root` to choose the other.
