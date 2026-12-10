import { describe, expect, it } from 'vitest'
import { COMMANDS, detectPackageManager } from '../src/cli/package-manager.ts'
import { fixtureTest } from './helpers.ts'

const NODE = { node: '24.0.0' } as unknown as NodeJS.ProcessVersions

describe('the package manager init speaks', () => {
  fixtureTest('is the one whose lockfile the project has', async ({ fixture }) => {
    for (const [file, manager] of [
      ['bun.lock', 'bun'],
      ['bun.lockb', 'bun'],
      ['deno.lock', 'deno'],
      ['pnpm-lock.yaml', 'pnpm'],
      ['yarn.lock', 'yarn'],
      ['package-lock.json', 'npm']
    ] as const) {
      const dir = `${file}-project`
      await fixture.write(`${dir}/${file}`, '')
      expect(await detectPackageManager(`${fixture.dir}/${dir}`, {}, NODE)).toBe(manager)
    }
  })

  fixtureTest('is the workspace lockfile for an app inside a monorepo', async ({ fixture }) => {
    await fixture.write('pnpm-lock.yaml', '')
    await fixture.write('apps/site/package.json', '{}')
    expect(await detectPackageManager(`${fixture.dir}/apps/site`, {}, NODE)).toBe('pnpm')
  })

  fixtureTest('beats whatever launched the command', async ({ fixture }) => {
    // `npx contentmap init` in a pnpm project should still say `pnpm add`.
    await fixture.write('pnpm-lock.yaml', '')
    const agent = { npm_config_user_agent: 'npm/11.0.0 node/v24.0.0 darwin arm64' }
    expect(await detectPackageManager(fixture.dir, agent, NODE)).toBe('pnpm')
  })

  fixtureTest('without a lockfile, is the one that launched it', async ({ fixture }) => {
    // No lockfile in a temp dir, nor in any directory above it.
    const agent = (name: string) => ({ npm_config_user_agent: `${name}/1.0.0 npm/? node/v24` })
    expect(await detectPackageManager(fixture.dir, agent('bun'), NODE)).toBe('bun')
    expect(await detectPackageManager(fixture.dir, agent('yarn'), NODE)).toBe('yarn')
    expect(await detectPackageManager(fixture.dir, agent('deno'), NODE)).toBe('deno')
  })

  fixtureTest('without either, is the runtime, then npm', async ({ fixture }) => {
    // `deno run -A npm:contentmap init` sets no user agent.
    const deno = { node: '24.0.0', deno: '2.9.8' } as unknown as NodeJS.ProcessVersions
    const bun = { node: '24.0.0', bun: '1.3.11' } as unknown as NodeJS.ProcessVersions
    expect(await detectPackageManager(fixture.dir, {}, deno)).toBe('deno')
    expect(await detectPackageManager(fixture.dir, {}, bun)).toBe('bun')
    expect(await detectPackageManager(fixture.dir, {}, NODE)).toBe('npm')
  })
})

describe('the commands it prints', () => {
  it('run contentmap on Bun, not on the Node its shebang names', () => {
    expect(COMMANDS.bun.build).toBe('bunx --bun contentmap build')
  })

  it('install npm packages through Deno', () => {
    expect(COMMANDS.deno.install(['contentmap', 'zod'])).toBe('deno add npm:contentmap npm:zod')
    expect(COMMANDS.deno.build).toBe('deno run -A npm:contentmap build')
  })
})
