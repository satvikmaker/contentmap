---
'@contentmap/next': patch
---

Fixes for `withContentmap`:

- It accepts a config typed `NextConfig`, as create-next-app writes it. The parameter was `Record<string, unknown>`, which an interface is not assignable to, so `next build` failed its type check on `next.config.ts`. The return type now keeps the config's own type.
- A config written as a function, `(phase, { defaultConfig }) => config`, is wrapped and called by Next as before. It was spread into an object, which copies nothing, so the whole config was silently dropped.
- `contentmap.config.ts` is looked up next to the `next.config` that calls `withContentmap`, not in the current directory, so `next build apps/web` from a repository root builds that app's content. Passing `root` or `config` still decides it.
- The content builds once per `next build`. Next evaluates `next.config` again in each worker it starts (child processes under webpack, a thread under Turbopack), and each one built the content again and ran `afterBuild` again: four times under webpack, twice under Turbopack.
- Warnings show. `next build` and each rebuild under `next dev` print the build's warnings, such as a misspelt frontmatter key, in the same format as `contentmap build`. They were printed only when there were errors.
- It works wherever it sits among other config plugins. `withMDX(withContentmap(config))` and `withBundleAnalyzer(...)` copy the config they are given, and the copy lost the `then` that makes Next wait for the first build. Next then compiled before the content existed, and a content build that failed no longer failed `next build`. The `then` is now an ordinary property, so it is copied along, and it resolves to the config Next is given, including what the other plugins added and without the `then` itself.
