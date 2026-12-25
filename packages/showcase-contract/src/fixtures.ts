import type { ConfigPutBody, ItemPutBody, TenantPutBody } from './api.js';
import type { ShowcaseConfigV1 } from './config.js';
import type { ShowcaseItemV1 } from './item.js';
import { THEME_PRESETS } from './theme.js';

/**
 * Recorded examples of every contract version. A version's examples never change once released:
 * the public app must keep reading them for as long as its range includes that version.
 */

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const editorialConfig: ShowcaseConfigV1 = {
  schemaVersion: 1,
  site: {
    name: 'Field Notes',
    tagline: 'Long reads from the workshop',
    about: 'Articles written from recorded talks.',
    locale: 'en',
    logo: null,
    indexable: false,
    archetype: { id: 'editorial', version: 1 },
    theme: {
      preset: 'paper',
      color: THEME_PRESETS.paper.color,
      dark: THEME_PRESETS.paper.dark,
      font: { heading: 'source-serif', body: 'inter' },
      radius: 'sm',
      density: 'comfortable',
    },
    home: [
      { type: 'hero' },
      { type: 'featured', limit: 3 },
      { type: 'latest', limit: 12 },
      { type: 'about' },
    ],
    item: { sourceLinks: 'public-youtube', timestamps: true, attribution: true },
    tracks: [{ id: 'notes', slug: 'notes', title: 'Notes', order: 0 }],
  },
  pipeline: {
    publish: { mode: 'manual', requireFit: false, syncOnReanalysis: 'auto', rules: {} },
    mapping: [],
    defaultTrackId: 'notes',
    extraction: { mode: 'direct' },
  },
};

const cookbookConfig: ShowcaseConfigV1 = {
  schemaVersion: 1,
  site: {
    name: 'Cooking Fit',
    tagline: 'Рецепты с высоким содержанием белка',
    about: 'Подборка рецептов.',
    locale: 'ru',
    logo: { sha256: SHA_B, ext: 'png', width: 256, height: 256, alt: 'Cooking Fit' },
    indexable: true,
    archetype: { id: 'cookbook', version: 1 },
    theme: {
      preset: 'terracotta',
      color: THEME_PRESETS.terracotta.color,
      font: { heading: 'playfair', body: 'manrope' },
      radius: 'lg',
      density: 'compact',
    },
    home: [
      { type: 'hero' },
      { type: 'search' },
      { type: 'trackGrid' },
      { type: 'trackRail', trackId: 'breakfast', limit: 6 },
      { type: 'latest', limit: 12 },
    ],
    item: { sourceLinks: 'none', timestamps: true, attribution: false },
    tracks: [
      { id: 'breakfast', slug: 'zavtraki', title: 'Завтраки', order: 0 },
      {
        id: 'mains',
        slug: 'osnovnye',
        title: 'Основные блюда',
        description: 'Обед и ужин',
        order: 1,
      },
    ],
  },
  pipeline: {
    publish: {
      mode: 'auto',
      autoSince: '2026-12-01T00:00:00Z',
      requireFit: true,
      fitCriteria: 'A complete recipe with ingredients and steps.',
      syncOnReanalysis: 'review',
      rules: {
        topicDeny: [7],
        categoryAny: [3, 4],
        contentTypes: ['video', 'text'],
        requireArticle: true,
        minChars: 200,
        textExcludes: ['реклама'],
      },
    },
    mapping: [{ when: { categoryIds: [3] }, trackId: 'breakfast', tags: ['завтрак'] }],
    defaultTrackId: 'mains',
    extraction: {
      mode: 'structured_llm',
      provider: 'claude-code',
      model: 'claude-sonnet-5-6',
      promptAddendum: 'Keep units metric.',
    },
  },
};

const editorialItem: ShowcaseItemV1 = {
  revision: 3,
  key: '0123456789abcdef',
  slug: 'how-the-workshop-runs',
  kind: 'article',
  title: 'How the workshop runs',
  dek: 'A walk through one week.',
  language: 'en',
  publishedAt: '2026-12-01T10:00:00.000Z',
  trackId: 'notes',
  tags: ['process'],
  featured: true,
  source: {
    provider: 'youtube',
    channelTitle: 'Workshop',
    url: 'https://www.youtube.com/watch?v=abc123',
    videoUrl: 'https://www.youtube.com/watch?v=abc123',
  },
  cover: { sha256: SHA_A, ext: 'webp', width: 1280, height: 720, alt: 'The bench' },
  body: {
    sections: [
      {
        heading: 'Monday',
        atMs: 0,
        paragraphs: ['Plans are drawn with `pencil` first.', 'Then the wood is chosen.'],
        figure: { sha256: SHA_A, ext: 'webp', width: 1280, height: 720, atMs: 12_000 },
      },
      { heading: 'Friday', atMs: 600_000, videoNumber: 2, paragraphs: ['Everything is oiled.'] },
    ],
    takeaways: [{ label: 'Start', text: 'Draw before cutting.', atMs: 5000 }],
  },
  extraction: null,
  searchText: 'Plans are drawn with pencil first. Then the wood is chosen. Everything is oiled.',
};

const cookbookItem: ShowcaseItemV1 = {
  revision: 1,
  key: 'fedcba9876543210',
  slug: 'syrniki',
  kind: 'article',
  title: 'Сырники',
  dek: 'Белковый завтрак за 20 минут.',
  language: 'ru',
  publishedAt: '2026-12-05T07:30:00+03:00',
  trackId: 'breakfast',
  tags: ['завтрак', 'творог'],
  featured: false,
  source: { provider: 'telegram', channelTitle: '' },
  cover: null,
  body: {
    sections: [{ heading: 'Приготовление', paragraphs: ['Смешать и обжарить.'] }],
    takeaways: [],
  },
  extraction: {
    archetype: 'cookbook',
    version: 1,
    data: {
      mealType: 'breakfast',
      servings: 2,
      prepMinutes: 10,
      cookMinutes: 10,
      ingredients: [
        { name: 'Творог', quantity: 400, unit: 'г' },
        { group: 'Подача', name: 'Сметана', quantity: null, unit: null, note: 'по вкусу' },
      ],
      steps: [{ text: 'Смешать творог с яйцом.', atMs: 15_000 }, { text: 'Обжарить.' }],
      sourceMacros: { basis: 'per_serving', calories: 320, proteinG: 34, carbsG: 18, fatG: null },
      estimatedMacros: null,
      tips: ['Творог лучше сухой.'],
      notes: [],
    },
  },
  searchText: 'Смешать и обжарить. Творог Сметана',
};

const academyItem: ShowcaseItemV1 = {
  revision: 12,
  key: '00ff00ff00ff00ff',
  slug: 'risk-per-trade',
  kind: 'article',
  title: 'Risk per trade',
  dek: 'Sizing a position before entering.',
  language: 'en',
  publishedAt: '2026-11-20T15:00:00Z',
  trackId: 'notes',
  tags: [],
  featured: false,
  source: { provider: 'telegram', channelTitle: 'Momentum PRO' },
  cover: null,
  body: {
    sections: [
      { heading: 'The rule', atMs: 30_000, videoNumber: 1, paragraphs: ['Never more than 1%.'] },
    ],
    takeaways: [{ label: '', text: 'Size from the stop.', atMs: 45_000, videoNumber: 1 }],
  },
  extraction: {
    archetype: 'academy',
    version: 1,
    data: {
      lane: 'learn',
      module: 'Risk',
      order: 2,
      difficulty: 'beginner',
      prerequisites: ['Order types'],
      objectives: ['Size a position from a stop distance'],
      keyTerms: [{ term: 'R', definition: 'The amount risked on one trade.' }],
      chapters: [{ title: 'The rule', atMs: 30_000, videoNumber: 1 }],
    },
  },
  searchText: 'Never more than 1%.',
};

const noteItem: ShowcaseItemV1 = {
  revision: 1,
  key: 'aaaaaaaaaaaaaaaa',
  slug: 'post',
  kind: 'note',
  title: 'A short note',
  dek: '',
  language: 'en',
  publishedAt: '2026-12-10T00:00:00Z',
  trackId: 'notes',
  tags: [],
  featured: false,
  source: { provider: 'web', channelTitle: 'Blog', url: 'https://example.com/post' },
  cover: null,
  body: { sections: [], takeaways: [] },
  extraction: {
    archetype: 'editorial',
    version: 1,
    data: { kicker: 'Note', pullQuote: null, readingMinutes: 1 },
  },
  searchText: '',
};

export interface ContractFixtures {
  configs: Record<string, ShowcaseConfigV1>;
  items: Record<string, ShowcaseItemV1>;
  tenantPut: TenantPutBody;
  configPut: ConfigPutBody;
  itemPut: ItemPutBody;
}

/** Examples by contract version. */
export const CONTRACT_FIXTURES: Record<number, ContractFixtures> = {
  1: {
    configs: { editorial: editorialConfig, cookbook: cookbookConfig },
    items: {
      editorial: editorialItem,
      cookbook: cookbookItem,
      academy: academyItem,
      note: noteItem,
    },
    tenantPut: { slug: 'fieldnotes', status: 'draft', revision: 1 },
    configPut: { revision: 1, channel: 'preview', site: editorialConfig.site },
    itemPut: {
      payloadHash: '2ca21a5bd1504731c7e8c0ec174d8753652c7bd7cc2fe12460ec87dfa42bec17',
      item: editorialItem,
    },
  },
};
