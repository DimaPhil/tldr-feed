import path from 'node:path';
import type { NextConfig } from 'next';

const workspaceRoot = path.join(import.meta.dirname, '..');

const config: NextConfig = {
  // Images come from object storage as stored; nothing goes through Vercel's optimizer.
  images: { unoptimized: true },
  poweredByHeader: false,
  // The contract package and the lockfile live one level up.
  outputFileTracingRoot: workspaceRoot,
  turbopack: { root: workspaceRoot },
};

export default config;
