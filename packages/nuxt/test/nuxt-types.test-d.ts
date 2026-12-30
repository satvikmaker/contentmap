import type { NuxtConfig } from 'nuxt/schema'
import { expectTypeOf, test } from 'vitest'
import contentmap, { contentmapModule } from '../src/index.ts'

/** What `modules` in nuxt.config.ts takes. */
type Modules = NonNullable<NuxtConfig['modules']>

// The README's way of passing options in code did not compile: the module's
// `getMeta` returned its metadata, where Nuxt's type wants a promise of it.
// The build ran all the same, since Nuxt awaits the call, so only the editor
// and `nuxt typecheck` complained.
test('is a module Nuxt accepts in `modules`', () => {
  expectTypeOf([contentmapModule({ config: 'contentmap.config.ts' })]).toExtend<Modules>()
  expectTypeOf([contentmap]).toExtend<Modules>()
})
