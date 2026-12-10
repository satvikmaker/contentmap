import { access } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'deno'

/** The two commands `contentmap init` prints, in each package manager's words. */
export const COMMANDS: Record<
  PackageManager,
  { install: (packages: readonly string[]) => string; build: string }
> = {
  npm: { install: p => `npm i ${p.join(' ')}`, build: 'npx contentmap build' },
  pnpm: { install: p => `pnpm add ${p.join(' ')}`, build: 'pnpm exec contentmap build' },
  yarn: { install: p => `yarn add ${p.join(' ')}`, build: 'yarn contentmap build' },
  // --bun, or bunx hands the CLI to Node whenever Node is installed: its
  // shebang is `#!/usr/bin/env node`, and bunx honours shebangs by default.
  bun: { install: p => `bun add ${p.join(' ')}`, build: 'bunx --bun contentmap build' },
  deno: {
    install: p => `deno add ${p.map(name => `npm:${name}`).join(' ')}`,
    build: 'deno run -A npm:contentmap build'
  }
}

/** Each manager's lockfile, looked for in this order in every directory. */
const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['deno.lock', 'deno'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm']
]

/**
 * The package manager a project installs with.
 *
 * The nearest lockfile first, at or above `root`, so an app inside a monorepo
 * gets the workspace's manager. It is the project's choice; what started this
 * process is not: `npx contentmap init` in a pnpm project should still say
 * `pnpm add`. A project with no lockfile yet falls back to the manager that
 * launched the command, which npm, pnpm, yarn, Bun and Deno all name in
 * `npm_config_user_agent`, then to the runtime itself, since `deno run
 * npm:contentmap init` sets no user agent at all.
 */
export async function detectPackageManager(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  versions: NodeJS.ProcessVersions = process.versions
): Promise<PackageManager> {
  for (let dir = resolve(root); ;) {
    for (const [file, manager] of LOCKFILES) {
      if (await exists(join(dir, file))) return manager
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const agent = env['npm_config_user_agent'] ?? ''
  for (const manager of ['pnpm', 'yarn', 'bun', 'deno', 'npm'] as const) {
    if (agent.startsWith(`${manager}/`)) return manager
  }
  if ((versions as Record<string, string | undefined>)['bun'] !== undefined) return 'bun'
  if ((versions as Record<string, string | undefined>)['deno'] !== undefined) return 'deno'
  return 'npm'
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}
