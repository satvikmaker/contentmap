import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { version } from 'vite'
import { expect, it } from 'vitest'

// EN16. The range ended in `^9` before there was a Vite 9. The plugin reaches
// into Vite's module graphs, runners and channels, which have changed in most
// majors, so npm must warn about one that nobody has run it on.
it('the peer range stops at the Vite these tests run against', () => {
  const manifest = JSON.parse(
    readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')
  ) as { peerDependencies: { vite: string } }
  const majors = manifest.peerDependencies.vite.match(/\d+/g)!.map(Number)
  expect(Math.max(...majors)).toBe(Number(version.split('.')[0]))
})
