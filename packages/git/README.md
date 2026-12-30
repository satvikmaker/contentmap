# @contentmap/git

When each document was created and last updated, and by whom, read from git. So
"updated on" no longer depends on somebody remembering to change the
frontmatter.

```bash
npm install @contentmap/git
```

```ts
import { defineConfig, defineCollection } from 'contentmap'
import { gitInfo } from '@contentmap/git'
import { z } from 'zod'

const posts = defineCollection({
  directory: 'content/posts',
  include: '**/*.md',
  schema: z.object({ title: z.string(), content: z.string() }),
  transform: async (doc, ctx) => ({ ...doc, ...(await gitInfo(ctx)) })
})

export default defineConfig({ collections: { posts } })
```

Every post now has `created` and `updated`, which are `Date | undefined`, and
`authors`, those with the most commits first. `gitHistory(ctx)` gives the commits
themselves.

- **Renames are followed**, so moving a post does not make it new.
- **One walk through the history** for all documents, not one for each: about 3
  seconds for 5,000 documents and 20,000 commits.
- **No guessed dates.** In a shallow clone, which is what most hosts build from,
  git claims that its oldest commit made every file. Those dates are `undefined`
  here, with a warning that says how to fetch the rest.
- **No email addresses** unless you ask for them with `emails: true`.

## Hosts

| Host           | For the whole history                                                                    |
| -------------- | ---------------------------------------------------------------------------------------- |
| GitHub Actions | `fetch-depth: 0` for `actions/checkout`                                                  |
| Vercel         | `VERCEL_DEEP_CLONE=true` in the environment variables. Widely used, not in Vercel's docs |
| Elsewhere      | `git fetch --unshallow` before the build                                                 |

Set `onIncomplete: 'fail'` to stop a build that lacks it.

Needs git 2.22 or later where the site is built.

[Documentation](https://satvikmaker.github.io/contentmap/docs/packages/git/)

MIT
