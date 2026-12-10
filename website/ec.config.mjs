// Expressive Code options, kept here rather than in astro.config.mjs because
// the terminal plugin is a function, and the <Code> component (used by
// <Install> and <Run>) can only read options from this file.
import { defineEcConfig } from '@astrojs/starlight/expressive-code'
import { terminal } from './src/lib/terminal.mjs'

export default defineEcConfig({
  themes: ['github-dark-default', 'github-light'],
  styleOverrides: {
    borderRadius: '0.6rem',
    codeFontFamily: "'JetBrains Mono Variable', ui-monospace, monospace"
  },
  plugins: [terminal()]
})
