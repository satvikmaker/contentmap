#!/usr/bin/env node
import { createRequire } from 'node:module'
import { startServer } from './server.ts'

const HELP = `contentmap-language-server — completion for frontmatter, from your contentmap schemas

An editor starts this; it is of no use in a terminal. Add it to your editor as
the command

  contentmap-language-server --stdio

for Markdown and MDX files.`

const args = process.argv.slice(2)
if (args.includes('--version') || args.includes('-v')) {
  const { version } = createRequire(import.meta.url)('../package.json') as { version: string }
  console.log(version)
} else if (args.includes('--help') || args.includes('-h') || process.stdin.isTTY) {
  console.log(HELP)
} else {
  // Without a transport named, the usual one.
  if (!args.some(arg => /^--(?:stdio|node-ipc|socket|pipe)/.test(arg))) process.argv.push('--stdio')
  startServer()
}
