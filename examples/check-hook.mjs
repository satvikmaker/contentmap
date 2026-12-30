// Proves two things about an example's framework build, which nothing but the
// integration can be responsible for: it ran contentmap's afterBuild hook, and
// it left the draft out.
//
// `reset` deletes the hook's output and the built site first, so `verify`
// afterwards reads what this build wrote. webpack does not empty `dist`: a
// chunk from an earlier build with drafts would still be in it.
import { readdir, readFile, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'

const FILE = 'public/search.json'
/** The title of `content/posts/unfinished.md`, in every example. */
const DRAFT = 'Unfinished Draft'
/** Where each framework puts the site it built. */
const OUTPUT = {
  astro: 'dist',
  next: '.next',
  nuxt: '.output',
  'react-router': 'build',
  sveltekit: '.svelte-kit/output',
  'tanstack-start': 'dist',
  vite: 'dist',
  webpack: 'dist'
}
const app = basename(process.cwd())
const [command] = process.argv.slice(2)

const fail = message => {
  console.error(`FAIL  ${message}`)
  process.exit(1)
}

if (command === 'reset') {
  await rm(FILE, { force: true })
  await rm(OUTPUT[app], { recursive: true, force: true })
} else if (command === 'verify') {
  const entries = JSON.parse(await readFile(FILE, 'utf8').catch(() => 'null'))
  if (!Array.isArray(entries) || entries.length === 0) {
    fail(`afterBuild did not write ${FILE} during this build`)
  }
  console.log(
    `PASS  afterBuild wrote ${FILE} (${entries.length} entries) during the framework build`
  )

  const site = await textOf(OUTPUT[app])
  // The published titles first: a scan that reads the wrong folder finds no
  // draft either.
  for (const { title } of entries) {
    if (!site.includes(title)) fail(`"${title}" is published but not in ${OUTPUT[app]}`)
  }
  if (JSON.stringify(entries).includes(DRAFT) || site.includes(DRAFT)) {
    fail(`the draft "${DRAFT}" is in the built site`)
  }
  console.log(`PASS  the draft is not in ${OUTPUT[app]}, and the published posts are`)
} else {
  console.error('usage: node check-hook.mjs reset|verify')
  process.exit(2)
}

/**
 * Every file under a directory, as one string. Not the search index, which
 * most frameworks copy from `public/`: it has every title in it, so a site of
 * empty pages passed.
 */
async function textOf(dir) {
  const files = await readdir(dir, { recursive: true, withFileTypes: true })
  const texts = await Promise.all(
    files
      .filter(f => f.isFile() && f.name !== basename(FILE))
      .map(f => readFile(join(f.parentPath, f.name), 'utf8'))
  )
  return texts.join('\n')
}
