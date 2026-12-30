import type { NextConfig } from 'next'
import { expectTypeOf, test } from 'vitest'
import { withContentmap } from '../src/index.ts'

// create-next-app writes `const nextConfig: NextConfig = { … }`. NextConfig
// is an interface, which is not assignable to the `Record<string, unknown>`
// this used to take, so wrapping it failed `next build`'s type check.
test('accepts a config typed NextConfig, and keeps its type', () => {
  const nextConfig: NextConfig = { reactStrictMode: true }
  const wrapped = withContentmap(nextConfig)
  expectTypeOf(wrapped).toExtend<NextConfig>()
  expectTypeOf(wrapped).toExtend<PromiseLike<NextConfig>>()
})

test('accepts no config at all', () => {
  expectTypeOf(withContentmap()).toExtend<PromiseLike<object>>()
})

test('keeps a function config a function Next can call', () => {
  const config = withContentmap(
    (phase: string, { defaultConfig }: { defaultConfig: NextConfig }) => ({
      ...defaultConfig,
      reactStrictMode: phase === 'phase-production-build'
    })
  )
  expectTypeOf(config).parameters.toEqualTypeOf<[string, { defaultConfig: NextConfig }]>()
  expectTypeOf(config).returns.resolves.toExtend<NextConfig>()
})

test('takes a promise of a config, and gives one back', () => {
  const config = withContentmap(Promise.resolve<NextConfig>({ reactStrictMode: true }))
  expectTypeOf(config).toEqualTypeOf<PromiseLike<NextConfig>>()
})
