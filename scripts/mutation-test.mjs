#!/usr/bin/env node
/**
 * Targeted mutation testing for critical security, correctness, and invariant logic.
 * Applies one semantic mutation at a time, runs the relevant test file(s), and verifies every
 * mutant is killed. Restores the mutated file in a `finally` block so the worktree stays clean.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const MUTANTS = [
  {
    name: 'csrf-guard: bypass HX-Request check',
    file: 'src/web/csrf-guard.ts',
    find: "if (c.req.header('hx-request') !== 'true')",
    replace: 'if (false)',
    test: 'test/unit/csrf-guard.test.ts',
  },
  {
    name: 'csrf-guard: bypass Sec-Fetch-Site cross-site check',
    file: 'src/web/csrf-guard.ts',
    find: "if (c.req.header('sec-fetch-site') === 'cross-site')",
    replace: 'if (false)',
    test: 'test/unit/csrf-guard.test.ts',
  },
  {
    name: 'frame-store: skip SHA-256 content-addressing invariant on write',
    file: 'src/article/frame-store.ts',
    find: 'invariant(matchesFrameId(id, data),',
    replace: 'invariant(true,',
    test: 'test/unit/article.test.tsx',
  },
  {
    name: 'secret-box: accept wrong format version in decrypt',
    file: 'src/settings/secret-box.ts',
    find: 'version !== VERSION',
    replace: 'false',
    test: 'test/unit/properties.test.ts',
  },
  {
    name: 'analysis-queue: drop claimToken ownership guard before analyze',
    file: 'src/analysis/analysis-queue.ts',
    find: "if (post && post.claimToken === claimToken && post.status === 'running')",
    replace: 'if (false)',
    test: 'test/unit/analysis-queue.test.ts',
  },
  {
    name: 'post-analyzer: send Gemini YouTube videos as article jobs',
    file: 'src/analysis/post-analyzer.ts',
    find: 'isAgentProvider(prompt.provider)',
    replace: 'true',
    test: 'test/unit/analyzers.test.ts',
  },
  {
    name: 'categories: leak unknown category names instead of filtering',
    file: 'src/analysis/categories.ts',
    find: 'return [...new Set(names.map(lookup).filter((name): name is string => Boolean(name)))];',
    replace: 'return [...new Set(names.map((n) => n.trim()).filter(Boolean))];',
    test: 'test/unit/properties.test.ts',
  },
  {
    name: 'post-feed: accept invalid dates in decodeCursor',
    file: 'src/channels/post-feed.ts',
    find: '!Number.isNaN(publishedAt.getTime())',
    replace: 'true',
    test: 'test/unit/properties.test.ts',
  },
  {
    name: 'sse: break CRLF split across chunk boundaries',
    file: 'src/lib/sse.ts',
    find: 'this.buffer.split(/\\r\\n|\\r(?!$)|\\n/)',
    replace: 'this.buffer.split(/\\r\\n|\\r|\\n/)',
    test: 'test/unit/properties.test.ts',
  },
  {
    name: 'errors: treat 4xx HttpError as transient',
    file: 'src/lib/errors.ts',
    find: 'error.status >= 500 || [408, 425, 429].includes(error.status)',
    replace: 'error.status >= 400',
    test: 'test/unit/analyzers.test.ts',
  },
  {
    name: 'api-routes: bypass Bearer token verification',
    file: 'src/web/routes/api-routes.ts',
    find: 'if (!given || !sameToken(given, expected))',
    replace: 'if (!given)',
    test: 'test/unit/api.test.ts',
  },
  {
    name: 'media-providers: ignore channel override in resolveMediaProvider',
    file: 'src/media-ingest/media-providers.ts',
    find: '[channel, global]',
    replace: '[global, channel]',
    test: 'test/unit/analyzers.test.ts',
  },
  {
    name: 'article: drop withFrames deduplication/filtering',
    file: 'src/article/article.ts',
    find: 'if (!frame) return section;',
    replace: 'if (false) return section;',
    test: 'test/unit/properties.test.ts',
  },
];

let killed = 0;
const survived = [];

for (const mutant of MUTANTS) {
  const original = readFileSync(mutant.file, 'utf8');
  if (!original.includes(mutant.find)) {
    console.error(`SETUP ERROR: target snippet not found in ${mutant.file} (${mutant.name})`);
    process.exit(2);
  }
  const mutated = original.replace(mutant.find, mutant.replace);
  writeFileSync(mutant.file, mutated);
  let died = false;
  try {
    execFileSync('pnpm', ['exec', 'vitest', 'run', '--reporter=dot', mutant.test], {
      stdio: 'pipe',
      timeout: 30_000,
    });
  } catch {
    died = true;
  } finally {
    writeFileSync(mutant.file, original);
  }
  if (died) {
    killed++;
    console.log(`  KILLED   ${mutant.name}`);
  } else {
    survived.push(mutant.name);
    console.error(`  SURVIVED ${mutant.name}`);
  }
}

console.log(
  `\nMutation score: ${killed}/${MUTANTS.length} killed (${Math.round((killed / MUTANTS.length) * 100)}%)`,
);
if (survived.length > 0) {
  console.error(`Surviving mutants:\n- ${survived.join('\n- ')}`);
  process.exit(1);
}
