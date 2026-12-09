import type { NextConfig } from 'next'
import { withContentmap } from '@contentmap/next'

// The shape create-next-app writes. `next build` type-checks this file, so
// this is the check that withContentmap accepts a config typed NextConfig.
const nextConfig: NextConfig = {}

export default withContentmap(nextConfig)
