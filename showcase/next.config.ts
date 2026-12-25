import path from 'node:path';
import type { NextConfig } from 'next';
import { SECURITY_HEADERS } from './src/routing/headers';

const workspaceRoot = path.join(import.meta.dirname, '..');

const config: NextConfig = {
  // Images come from object storage as stored; nothing goes through Vercel's optimizer.
  images: { unoptimized: true },
  poweredByHeader: false,
  // The contract package and the lockfile live one level up.
  outputFileTracingRoot: workspaceRoot,
  turbopack: { root: workspaceRoot },
  // The proxy sets the same headers on what it answers; this covers what it does not see.
  headers: async () => [
    {
      source: '/:path*',
      headers: SECURITY_HEADERS.map(([key, value]) => ({ key, value })),
    },
  ],
};

export default config;
