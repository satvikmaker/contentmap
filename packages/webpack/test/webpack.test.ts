import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ContentmapWebpackPlugin } from '../src/index.ts'

describe('README', () => {
  it('the CommonJS example constructs the plugin', async () => {
    // `const ContentmapWebpackPlugin = require('@contentmap/webpack')` gets the
    // module namespace — require() of an ES module returns it — and
    // `new` on that threw "is not a constructor".
    const readme = readFileSync(join(import.meta.dirname, '../README.md'), 'utf8')
    const code = readme.match(/```js\n(\/\/ webpack\.config\.js\n[\s\S]*?)```/)?.[1]
    expect(code).toBeDefined()
    const namespace = await import('../src/index.ts')
    const module = { exports: {} as { plugins?: unknown[] } }
    const require = (id: string) => {
      if (id !== '@contentmap/webpack') throw new Error(`unexpected require: ${id}`)
      return namespace
    }
    new Function('require', 'module', code!)(require, module)
    expect(module.exports.plugins?.[0]).toBeInstanceOf(ContentmapWebpackPlugin)
  })
})
