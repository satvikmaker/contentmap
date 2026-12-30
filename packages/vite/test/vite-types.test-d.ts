import { describe, expectTypeOf, it } from 'vitest'
import { defineConfig, type Plugin, type ViteDevServer } from 'vite'
import contentmap, { type VitePluginLike } from '../src/index.ts'

/** What the plugin's `configureServer` says it will be handed. */
type ServerItExpects = Parameters<NonNullable<VitePluginLike['configureServer']>>[0]

/**
 * The plugin types the Vite objects it touches structurally, so it installs
 * without pinning a Vite major. That only holds while Vite's real server still
 * fits the structure — and nothing checked that it did. The fix for #2 made
 * those structural types much more specific, which is exactly the change that
 * could have stopped describing Vite.
 *
 * The check has to be against ViteDevServer itself. Assigning the plugin to
 * Vite's `PluginOption` proves nothing: it is permissive enough that a plugin
 * whose hooks Vite could not call still type-checks, which is how a first
 * version of this test passed against a deliberately broken plugin.
 */
describe('@contentmap/vite against Vite’s own types', () => {
  it('is handed something Vite’s real dev server satisfies', () => {
    expectTypeOf<ViteDevServer>().toExtend<ServerItExpects>()
  })

  it('compiles where a user puts it', () => {
    defineConfig({ plugins: [contentmap()] })
  })

  it('is a Vite `Plugin`, which is all that Vite 5, 6 and 7 accept', () => {
    // Vite 8's `PluginOption` takes nearly anything, so the line above passes
    // whatever the plugin looks like. The one before it is `Plugin` or a list
    // of them, and there the README's own vite.config.ts did not compile.
    const plugin: Plugin = contentmap()
    expectTypeOf(plugin).toExtend<Plugin>()
  })
})
