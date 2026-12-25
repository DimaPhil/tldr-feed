// Writes the request bodies of `smoke.sh` into the directory given as the first argument.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CONTRACT_FIXTURES } from '@tldr-feed/showcase-contract/fixtures';
import { payloadHashOf } from '@tldr-feed/showcase-contract/node';

const dir = process.argv[2];
if (!dir) throw new Error('usage: smoke-fixtures.mjs <directory>');
mkdirSync(dir, { recursive: true });
const write = (name, value) =>
  writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));

// A one-pixel PNG: the smallest thing the asset endpoint accepts as an image.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const sha256 = createHash('sha256').update(png).digest('hex');
writeFileSync(path.join(dir, 'asset.png'), png);
write('asset.name', `${sha256}.png`);

const fixtures = CONTRACT_FIXTURES[1];
const image = { sha256, ext: 'png', width: 1, height: 1, alt: 'A pixel' };
const item = {
  ...fixtures.items.editorial,
  revision: 1,
  cover: image,
  body: {
    ...fixtures.items.editorial.body,
    sections: fixtures.items.editorial.body.sections.map(({ figure: _figure, ...rest }) => rest),
  },
};
const slug = process.argv[3] ?? 'smoketest';
for (const status of ['draft', 'live', 'paused'])
  write(`tenant-${status}.json`, {
    slug,
    status,
    revision: { draft: 1, live: 2, paused: 3 }[status],
  });
write('config-preview.json', {
  revision: 1,
  channel: 'preview',
  site: fixtures.configs.editorial.site,
});
write('config-live.json', {
  revision: 1,
  channel: 'live',
  site: { ...fixtures.configs.editorial.site, indexable: true },
});
// A second showcase, live from the start and not asking to be listed by search engines.
write('hidden-tenant.json', {
  slug: process.argv[4] ?? 'smokehidden',
  status: 'live',
  revision: 1,
});
write('hidden-config.json', {
  revision: 1,
  channel: 'live',
  site: { ...fixtures.configs.editorial.site, indexable: false },
});
write('assets-missing.json', {
  assets: [{ sha256, ext: 'png', bytes: png.length, width: 1, height: 1 }],
});
write('item.json', { payloadHash: payloadHashOf(item), item });
write('item.key', item.key);
write('item.path', `/p/${item.slug}-${item.key}`);
