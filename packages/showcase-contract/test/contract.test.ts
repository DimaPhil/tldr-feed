import { describe, expect, it } from 'vitest';
import { CONTRACT_FIXTURES } from '../src/fixtures.js';
import {
  CONTRACT_RANGE,
  CONTRACT_VERSION,
  FONT_IDS,
  RESERVED_SLUGS,
  THEME_PRESETS,
  THEME_PRESET_IDS,
  assetRef,
  configIssues,
  contractOfHeader,
  contractSupported,
  contrastIssues,
  contrastRatio,
  entryPath,
  entrySlug,
  itemAssets,
  itemExtraction,
  keyOfEntryPath,
  parseShowcaseConfig,
  showcaseConfigV1,
  showcaseItemV1,
  siteConfig,
  slugOfHost,
  slugProblem,
  wireSchemas,
} from '../src/index.js';
import { canonicalJson, itemKeyOf, payloadHashOf } from '../src/node.js';

const v1 = CONTRACT_FIXTURES[1]!;

describe('slugs', () => {
  it('accepts 3–32 character labels and refuses the rest', () => {
    for (const ok of ['abc', 'momentum', 'cooking-fit', 'a1b', 'a'.repeat(32)])
      expect(slugProblem(ok), ok).toBeNull();
    for (const bad of ['ab', 'a'.repeat(33), '-abc', 'abc-', 'Abc', 'a_b', 'a.b', '', 'xn--abc'])
      expect(slugProblem(bad), bad).toBe('format');
  });

  it('refuses every reserved label', () => {
    for (const reserved of RESERVED_SLUGS) expect(slugProblem(reserved)).toBe('reserved');
  });

  it('reads the showcase of a host only directly under the platform domain', () => {
    expect(slugOfHost('momentum.fieldbooks.page', 'fieldbooks.page')).toBe('momentum');
    expect(slugOfHost('Momentum.Fieldbooks.Page:443', 'fieldbooks.page')).toBe('momentum');
    for (const host of [
      'fieldbooks.page',
      'ingest.fieldbooks.page',
      'a.momentum.fieldbooks.page',
      'momentum.fieldbooks.page.evil.com',
      'momentumfieldbooks.page',
      'momentum.other.page',
      '',
    ])
      expect(slugOfHost(host, 'fieldbooks.page'), host).toBeNull();
  });

  it('makes URL parts from titles and finds the key again', () => {
    expect(entrySlug('How the Workshop runs!')).toBe('how-the-workshop-runs');
    expect(entrySlug('Сырники с творогом')).toBe('syrniki-s-tvorogom');
    expect(entrySlug('Crème brûlée')).toBe('creme-brulee');
    expect(entrySlug('🙂')).toBe('post');
    expect(entrySlug('x'.repeat(200)).length).toBeLessThanOrEqual(80);
    const path = entryPath({ slug: 'syrniki', key: '0123456789abcdef' });
    expect(path).toBe('/p/syrniki-0123456789abcdef');
    expect(keyOfEntryPath('syrniki-0123456789abcdef')).toBe('0123456789abcdef');
    expect(keyOfEntryPath('renamed-since-0123456789abcdef')).toBe('0123456789abcdef');
    expect(keyOfEntryPath('0123456789abcdef')).toBe('0123456789abcdef');
    expect(keyOfEntryPath('syrniki0123456789abcdef')).toBeNull();
    expect(keyOfEntryPath('syrniki-0123456789ABCDEF')).toBeNull();
    expect(keyOfEntryPath('short')).toBeNull();
  });
});

describe('theme', () => {
  it('computes WCAG contrast', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBe(1);
    expect(contrastRatio('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });

  it('ships presets that pass WCAG AA in both color schemes', () => {
    for (const id of THEME_PRESET_IDS) {
      const preset = THEME_PRESETS[id];
      expect(contrastIssues(preset.color, id)).toEqual([]);
      if (preset.dark) expect(contrastIssues(preset.dark, `${id}.dark`)).toEqual([]);
    }
  });

  it('reports the unreadable pair', () => {
    const issues = contrastIssues({ ...THEME_PRESETS.paper.color, muted: '#d0d0d0' }, 'c');
    expect(issues.map((issue) => issue.path)).toEqual(['c.muted', 'c.muted']);
    expect(issues[0]!.message).toContain('WCAG AA needs 4.5');
  });

  it('bundles a closed list of fonts', () => {
    expect(new Set(FONT_IDS).size).toBe(FONT_IDS.length);
  });
});

describe('config', () => {
  it('accepts the recorded configs', () => {
    for (const config of Object.values(v1.configs))
      expect(parseShowcaseConfig(config)).toEqual({ ok: true, config });
  });

  it('refuses anything that is not declared: no markup, styles or scripts fit in', () => {
    const config = structuredClone(v1.configs.editorial!) as Record<string, any>;
    config.site.customCss = 'body { display: none }';
    expect(showcaseConfigV1.safeParse(config).success).toBe(false);
    const block = structuredClone(v1.configs.editorial!) as Record<string, any>;
    block.site.home.push({ type: 'html', html: '<script>' });
    expect(showcaseConfigV1.safeParse(block).success).toBe(false);
    const font = structuredClone(v1.configs.editorial!) as Record<string, any>;
    font.site.theme.font.body = 'https://evil.example/font.woff2';
    expect(showcaseConfigV1.safeParse(font).success).toBe(false);
  });

  it('finds references to tracks that do not exist and unusable extraction settings', () => {
    const config = structuredClone(v1.configs.cookbook!);
    config.site.home.push({ type: 'trackRail', trackId: 'gone', limit: 3 });
    config.site.tracks.push({ id: 'mains', slug: 'zavtraki', title: 'Again', order: 2 });
    config.pipeline.defaultTrackId = 'missing';
    config.pipeline.mapping[0]!.trackId = 'nope';
    config.pipeline.extraction = { mode: 'direct' };
    config.pipeline.publish.fitCriteria = ' ';
    expect(configIssues(config).map((issue) => issue.path)).toEqual([
      'site.tracks',
      'site.tracks',
      'site.home.5.trackId',
      'pipeline.defaultTrackId',
      'pipeline.mapping.0.trackId',
      'pipeline.publish.requireFit',
      'pipeline.publish.fitCriteria',
    ]);
    const parsed = parseShowcaseConfig(config);
    expect(parsed.ok).toBe(false);
  });

  it('needs a provider and model for structured extraction', () => {
    const config = structuredClone(v1.configs.cookbook!);
    config.pipeline.extraction = { mode: 'structured_llm', provider: 'codex' };
    expect(configIssues(config).map((issue) => issue.path)).toEqual(['pipeline.extraction']);
  });

  it('reports shape problems with their path', () => {
    const parsed = parseShowcaseConfig({ ...v1.configs.editorial, schemaVersion: 2 });
    expect(parsed).toMatchObject({ ok: false, issues: [{ path: 'schemaVersion' }] });
  });
});

describe('items', () => {
  it('accepts the recorded entries unchanged', () => {
    for (const item of Object.values(v1.items)) expect(showcaseItemV1.parse(item)).toEqual(item);
  });

  it('drops members it does not know instead of storing them', () => {
    const parsed = showcaseItemV1.parse({ ...v1.items.editorial, postId: 42, prompt: 'secret' });
    expect(parsed).toEqual(v1.items.editorial);
  });

  it('refuses links that are not public https URLs, and NUL characters', () => {
    const item = v1.items.editorial!;
    for (const url of [
      'http://example.com',
      'javascript:alert(1)',
      'https://u:p@example.com',
      '/x',
    ])
      expect(showcaseItemV1.safeParse({ ...item, source: { ...item.source, url } }).success).toBe(
        false,
      );
    expect(showcaseItemV1.safeParse({ ...item, title: 'a\u0000b' }).success).toBe(false);
  });

  it('checks archetype data against its archetype', () => {
    const cookbook = v1.items.cookbook!.extraction!;
    expect(itemExtraction.safeParse({ ...cookbook, archetype: 'academy' }).success).toBe(false);
    expect(itemExtraction.safeParse({ ...cookbook, version: 2 }).success).toBe(false);
    expect(itemExtraction.parse(null)).toBeNull();
  });

  it('lists each image of an entry once', () => {
    expect(itemAssets(v1.items.editorial!).map((asset) => asset.sha256)).toEqual(['a'.repeat(64)]);
    expect(itemAssets(v1.items.cookbook!)).toEqual([]);
  });

  it('refuses asset references that are not content hashes', () => {
    expect(assetRef.safeParse({ sha256: '../etc', ext: 'webp', width: 1, height: 1 }).success).toBe(
      false,
    );
    expect(
      assetRef.safeParse({ sha256: 'a'.repeat(64), ext: 'svg', width: 1, height: 1 }).success,
    ).toBe(false);
  });
});

describe('hashes', () => {
  it('derives the item key from the source identity', () => {
    // sha256 of the bytes "telegram", 0, "-1001234", 0, "567"
    expect(itemKeyOf('telegram', '-1001234', '567')).toBe('f13c6ed7819ed3c5');
    expect(itemKeyOf('telegram', '-1001234', '567')).not.toBe(
      itemKeyOf('telegram', '-1001234567', ''),
    );
    expect(itemKeyOf('x', 'ab', 'c')).not.toBe(itemKeyOf('x', 'a', 'bc'));
  });

  it('hashes content, not key order or the revision', () => {
    expect(canonicalJson({ b: 1, a: [{ d: undefined, c: null }] })).toBe(
      '{"a":[{"c":null}],"b":1}',
    );
    const item = v1.items.editorial!;
    const reordered = Object.fromEntries(Object.entries(item).toReversed()) as typeof item;
    expect(payloadHashOf(reordered)).toBe(payloadHashOf(item));
    expect(payloadHashOf({ ...item, revision: 99 })).toBe(payloadHashOf(item));
    expect(payloadHashOf({ ...item, title: 'Other' })).not.toBe(payloadHashOf(item));
    expect(v1.itemPut.payloadHash).toBe(payloadHashOf(v1.itemPut.item));
  });
});

describe('contract versions', () => {
  it('the private app speaks a version the public app reads', () => {
    expect(contractSupported(CONTRACT_RANGE)).toBe(true);
    expect(CONTRACT_RANGE.max).toBe(CONTRACT_VERSION);
    expect(contractSupported({ min: 2, max: 3 })).toBe(false);
  });

  it('reads the version header', () => {
    expect(contractOfHeader('1')).toBe(1);
    expect(contractOfHeader(null)).toBe(CONTRACT_RANGE.min);
    for (const bad of ['0', '-1', '1.5', 'v1', '1e3']) expect(contractOfHeader(bad)).toBeNull();
  });

  it('has recorded examples for every version in range, and reads all of them', () => {
    for (let version = CONTRACT_RANGE.min; version <= CONTRACT_RANGE.max; version++) {
      const schemas = wireSchemas(version);
      const fixtures = CONTRACT_FIXTURES[version];
      expect(schemas, `schemas of v${version}`).not.toBeNull();
      expect(fixtures, `fixtures of v${version}`).toBeDefined();
      expect(schemas!.tenantPut.parse(fixtures!.tenantPut)).toEqual(fixtures!.tenantPut);
      expect(schemas!.configPut.parse(fixtures!.configPut)).toEqual(fixtures!.configPut);
      expect(schemas!.itemPut.parse(fixtures!.itemPut)).toEqual(fixtures!.itemPut);
      for (const item of Object.values(fixtures!.items))
        expect(schemas!.itemPut.safeParse({ payloadHash: 'f'.repeat(64), item }).success).toBe(
          true,
        );
      for (const config of Object.values(fixtures!.configs))
        expect(siteConfig.parse(config.site)).toEqual(config.site);
    }
    expect(wireSchemas(CONTRACT_RANGE.max + 1)).toBeNull();
    expect(wireSchemas(CONTRACT_RANGE.min - 1)).toBeNull();
  });
});
