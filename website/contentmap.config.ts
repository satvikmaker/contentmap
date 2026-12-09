// This website's own content layer — built with contentmap, through
// @contentmap/vite inside Astro's Vite config.
//
//   releases    the GitHub Releases API, through http()
//   roadmap     content/roadmap.yaml, one document per item
//   packages    content/packages.yaml
//   benchmarks  content/benchmarks/*.json, one file per dated run
//
// Pages import them from `contentmap/generated` and query them with the same
// typed select/where/sortBy API the docs describe.
import { defineCollection, defineConfig, http } from 'contentmap'
import { markdown } from '@contentmap/markdown'
import { shiki } from '@contentmap/shiki'
import { z } from 'zod'

interface GitHubRelease {
  tag_name: string
  name: string | null
  body: string | null
  html_url: string
  created_at: string
  published_at: string | null
  draft: boolean
  prerelease: boolean
}

// The hand-written notes the release workflow publishes. Their frontmatter
// carries a one-line summary that GitHub never sees; the releases page joins it
// back on by version, and falls back to an excerpt for a release without one.
const notes = defineCollection({
  name: 'notes',
  directory: '../.github/release-notes',
  include: '[0-9]*.md',
  schema: z.object({ title: z.string(), summary: z.string() })
})

const releases = defineCollection({
  name: 'releases',
  loader: http<GitHubRelease>({
    url: 'https://api.github.com/repos/satvikmaker/contentmap/releases?per_page=100',
    // A token lifts the 60-requests-an-hour limit in CI. contentmap keeps
    // credentials out of its cache and redacts them from diagnostics.
    headers: () => ({
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {})
    }),
    id: release => release.tag_name,
    body: release => release.body ?? '',
    data: release => ({
      tag: release.tag_name,
      title: release.name ?? release.tag_name,
      url: release.html_url,
      // GitHub documents created_at as the date of the tagged commit, which
      // keeps a backfilled release on the day it actually shipped.
      date: release.created_at,
      draft: release.draft,
      prerelease: release.prerelease
    }),
    onError: 'cache'
  }),
  schema: z.object({
    tag: z.string().regex(/^contentmap@\d+\.\d+\.\d+/),
    title: z.string(),
    url: z.url(),
    date: z.coerce.date(),
    draft: z.boolean(),
    prerelease: z.boolean()
  }),
  transform: async (release, ctx) => {
    const version = release.tag.slice('contentmap@'.length)
    const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number)
    const note = (await ctx.documents(notes)).find(n => n._meta.id === version)
    return {
      ...release,
      version,
      // Releases are titled "contentmap 1.2.1 — Name"; the page shows the name.
      name: release.title.replace(/^contentmap \S+ — /, ''),
      kind: patch > 0 ? 'patch' : minor > 0 || major === 0 ? 'minor' : 'major',
      order: major * 1_000_000 + minor * 1_000 + patch,
      html: await ctx.markdown(),
      summary: note?.summary ?? (await ctx.excerpt({ length: 180 }))
    }
  }
})

// Documents from one array file get ids `roadmap[0]`, `roadmap[1]`, … and the
// default sort is by id, which puts `roadmap[10]` before `roadmap[2]`. The
// order in the file is the priority order, so keep it.
const position = (doc: { _meta: { id: string } }) => Number(/\[(\d+)\]$/.exec(doc._meta.id)?.[1] ?? 0)

const roadmap = defineCollection({
  name: 'roadmap',
  directory: 'content',
  include: 'roadmap.yaml',
  sort: (a, b) => position(a) - position(b),
  schema: z.object({
    key: z.string(),
    title: z.string(),
    status: z.enum(['now', 'next', 'later', 'exploring']),
    area: z.enum(['Content', 'Types and editors', 'Performance', 'Ecosystem', 'AI', 'Sources']),
    summary: z.string(),
    detail: z.string().optional()
  })
})

const packages = defineCollection({
  name: 'packages',
  directory: 'content',
  include: 'packages.yaml',
  sort: (a, b) => position(a) - position(b),
  schema: z.object({
    name: z.string(),
    slug: z.string(),
    group: z.enum(['Core', 'Frameworks', 'Rendering', 'Assets and search', 'Tooling']),
    summary: z.string(),
    install: z.string()
  })
})

// Timings of one tool over every timed round: the median is the headline,
// and min and max show how much it moved.
const spread = z.object({
  median: z.number(),
  min: z.number(),
  max: z.number(),
  runs: z.array(z.number())
})

// A result is never edited after it is published. Fields are optional because
// older runs measured less: the first published figures had no timings at all.
const tool = z.object({
  id: z.string(),
  label: z.string(),
  version: z.string(),
  validator: z.string(),
  error: z.string().optional(),
  packages: z.number().int().optional(),
  installBytes: z.number().optional(),
  outputBytes: z.number().optional(),
  coldMs: z.number().optional(),
  warmMs: z.number().optional(),
  cold: spread.optional(),
  warm: spread.optional(),
  // One valid document and one missing a required field.
  violation: z.object({ exitCode: z.number(), documents: z.number(), of: z.number() }).optional(),
  bundleKb: z.number().optional(),
  bundleGzipKb: z.number().optional()
})

const benchmarks = defineCollection({
  name: 'benchmarks',
  directory: 'content/benchmarks',
  include: '*.json',
  schema: z.object({
    // 1: scripts/bench-compare.mjs and bundle-size.mjs on the host, bundle
    //    unminified with the runtime left out.
    // 2: scripts/bench-suite.mjs in the pinned container, bundle minified with
    //    the runtime included, every tool measured in the same run.
    schema: z.number().int().default(1),
    date: z.iso.date(),
    startedAt: z.iso.datetime().optional(),
    finishedAt: z.iso.datetime().optional(),
    title: z.string(),
    // "run": produced by a benchmark script and saved as it came out.
    // "readme": figures published before results were saved as files,
    // recovered from the README at `commit`.
    source: z.enum(['run', 'readme']).default('run'),
    command: z.string(),
    script: z.string(),
    commit: z.string().optional(),
    corpus: z.number().int(),
    machine: z.object({
      cpu: z.string(),
      cores: z.number().optional(),
      memoryGb: z.number().optional(),
      os: z.string(),
      node: z.string().optional()
    }),
    // Where the run happened, when it ran in the pinned container.
    environment: z
      .object({
        host: z.string().optional(),
        hostOs: z.string().optional(),
        kernel: z.string().optional(),
        hostCpus: z.number().optional(),
        hostMemoryGb: z.number().optional(),
        docker: z.string().optional(),
        image: z.string().optional(),
        imageDigest: z.string().optional(),
        cpuset: z.string().optional(),
        memoryLimit: z.string().optional(),
        npm: z.string().optional(),
        stealPercent: z.number().optional()
      })
      .optional(),
    method: z
      .object({
        rounds: z.number(),
        warmup: z.number(),
        order: z.string(),
        timer: z.string(),
        body: z.string()
      })
      .optional(),
    loadAverage: z.number().optional(),
    timingsReliable: z.boolean(),
    note: z.string(),
    tools: z.array(tool).min(2),
    bundle: z
      .object({
        command: z.string(),
        script: z.string(),
        documents: z.number(),
        question: z.string(),
        corpusKb: z.number(),
        contentmapKb: z.number(),
        contentmapGzipKb: z.number(),
        contentCollectionsKb: z.number(),
        // When Content Collections' figure was measured. Older runs reused
        // one figure; a run of the Docker suite measures it every time.
        contentCollectionsDate: z.iso.date(),
        runtimeGzipBytes: z.number().optional(),
        runtimeBudgetBytes: z.number().optional()
      })
      .optional(),
    footprint: z
      .object({
        command: z.string(),
        script: z.string(),
        core: z.object({ packages: z.number(), mb: z.number() }),
        withZod: z.object({ packages: z.number(), mb: z.number() })
      })
      .optional()
  })
})

export default defineConfig({
  // Release notes carry code samples. Shiki colours them at build time with a
  // light and a dark theme, so the page ships HTML and no highlighter.
  renderer: markdown({
    extensions: [await shiki({ theme: { light: 'github-light', dark: 'github-dark-default' } })]
  }),
  collections: { notes, releases, roadmap, packages, benchmarks }
})
