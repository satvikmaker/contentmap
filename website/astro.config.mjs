// @ts-check
import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'
import contentmap from '@contentmap/vite'

const repo = 'https://github.com/satvikmaker/contentmap'

// GitHub Pages serves the project at /contentmap/. Everything that links
// internally goes through `import.meta.env.BASE_URL`, so a custom domain later
// is a two-line change here.
export default defineConfig({
  site: 'https://satvikmaker.github.io',
  base: '/contentmap',
  trailingSlash: 'ignore',
  // The site's own data — releases, roadmap, packages, benchmarks — is built
  // by contentmap. The plugin builds before the first module resolves, keeps
  // it fresh in dev, and registers the `contentmap/generated` alias.
  vite: {
    plugins: [contentmap()],
    // Starlight is bundled into the prerender chunks, and satteri, the HTML
    // parser its tabs use, loads a native binary. Bundled, satteri looked for
    // that binary from the chunk, which finds whichever version pnpm hoisted:
    // after a fresh install, a binary of another satteri version, and every
    // page with tabs failed with "Invalid typed array length". Loaded from
    // node_modules, it finds its own.
    ssr: { external: ['satteri'] }
  },
  integrations: [
    starlight({
      title: 'contentmap',
      description:
        'A type-safe content layer for JavaScript and TypeScript. Markdown, MDX, YAML, JSON and remote APIs, validated against your schema and emitted as typed modules.',
      logo: {
        light: './public/logo-light.svg',
        dark: './public/logo-dark.svg',
        alt: 'contentmap'
      },
      favicon: '/favicon.svg',
      social: [
        { icon: 'github', label: 'GitHub', href: repo },
        { icon: 'npm', label: 'npm', href: 'https://www.npmjs.com/package/contentmap' }
      ],
      editLink: { baseUrl: `${repo}/edit/main/website/` },
      // src/pages/404.astro replaces Starlight's 404 route.
      disable404Route: true,
      lastUpdated: true,
      customCss: [
        '@fontsource-variable/inter',
        '@fontsource-variable/jetbrains-mono',
        './src/styles/theme.css'
      ],
      components: {
        SocialIcons: './src/components/HeaderNav.astro',
        Hero: './src/components/Hero.astro',
        Footer: './src/components/DocsFooter.astro'
      },
      head: [
        { tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/contentmap/apple-touch-icon.png' } },
        { tag: 'meta', attrs: { property: 'og:image', content: 'https://satvikmaker.github.io/contentmap/og.png' } },
        { tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
        {
          tag: 'link',
          attrs: {
            rel: 'alternate',
            type: 'application/rss+xml',
            title: 'contentmap releases',
            href: '/contentmap/releases/rss.xml'
          }
        }
      ],
      expressiveCode: {
        themes: ['github-dark-default', 'github-light'],
        styleOverrides: { borderRadius: '0.6rem', codeFontFamily: "'JetBrains Mono Variable', ui-monospace, monospace" }
      },
      sidebar: [
        {
          label: 'Start here',
          items: [
            { label: 'Introduction', slug: 'docs' },
            { label: 'Quick start', slug: 'docs/start/quick-start' },
            { label: 'Bun and Deno', slug: 'docs/start/bun-and-deno' },
            { label: 'How it works', slug: 'docs/start/how-it-works' },
            { label: 'Why contentmap', slug: 'docs/start/why' },
            { label: 'Philosophy', slug: 'docs/start/philosophy' }
          ]
        },
        { label: 'Guides', items: [{ autogenerate: { directory: 'docs/guides' } }] },
        { label: 'Frameworks', items: [{ autogenerate: { directory: 'docs/frameworks' } }] },
        { label: 'Packages', items: [{ autogenerate: { directory: 'docs/packages' } }] },
        { label: 'Migrating', items: [{ autogenerate: { directory: 'docs/migrate' } }] },
        { label: 'Reference', items: [{ autogenerate: { directory: 'docs/reference' } }] },
        { label: 'Compare', items: [{ autogenerate: { directory: 'docs/compare' } }] },
        {
          label: 'Project',
          items: [
            { label: 'Release history', slug: 'docs/project/release-history' },
            { label: 'Everything that ships', slug: 'docs/project/features' },
            { label: 'Stability and versioning', slug: 'docs/project/stability' },
            { label: 'Contributing', slug: 'docs/project/contributing' },
            { label: 'FAQ', slug: 'docs/project/faq' },
            { label: 'Releases feed', link: '/releases/', attrs: { class: 'sidebar-app-link' } },
            { label: 'Roadmap', link: '/roadmap/', attrs: { class: 'sidebar-app-link' } }
          ]
        }
      ]
    })
  ]
})
