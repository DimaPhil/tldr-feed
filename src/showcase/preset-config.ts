import {
  ARCHETYPE_VERSION,
  type ArchetypeId,
  SHOWCASE_CONFIG_VERSION,
  type ShowcaseConfigV1,
  THEME_PRESETS,
  type ThemePresetId,
} from '@tldr-feed/showcase-contract';

/** How each archetype starts out: its look and the blocks of its home page. */
const STARTS: Record<
  ArchetypeId,
  {
    preset: ThemePresetId;
    font: ShowcaseConfigV1['site']['theme']['font'];
    home: ShowcaseConfigV1['site']['home'];
    track: string;
  }
> = {
  editorial: {
    preset: 'paper',
    font: { heading: 'source-serif', body: 'inter' },
    home: [
      { type: 'hero' },
      { type: 'featured', limit: 3 },
      { type: 'latest', limit: 12 },
      { type: 'about' },
    ],
    track: 'Articles',
  },
  cookbook: {
    preset: 'terracotta',
    font: { heading: 'playfair', body: 'manrope' },
    home: [
      { type: 'hero' },
      { type: 'search' },
      { type: 'trackGrid' },
      { type: 'latest', limit: 12 },
    ],
    track: 'Recipes',
  },
  academy: {
    preset: 'slate',
    font: { heading: 'inter', body: 'inter' },
    home: [
      { type: 'hero' },
      { type: 'trackGrid' },
      { type: 'latest', limit: 12 },
      { type: 'about' },
    ],
    track: 'Lessons',
  },
};

/**
 * The configuration a showcase starts with: one track, the archetype's default look, nothing
 * published by itself and no model asked. Everything about it can be changed afterwards.
 */
export function presetConfig(name: string, archetype: ArchetypeId = 'editorial'): ShowcaseConfigV1 {
  const start = STARTS[archetype];
  const colors = THEME_PRESETS[start.preset];
  return {
    schemaVersion: SHOWCASE_CONFIG_VERSION,
    site: {
      name,
      tagline: '',
      about: '',
      locale: 'en',
      logo: null,
      indexable: false,
      archetype: { id: archetype, version: ARCHETYPE_VERSION },
      theme: {
        preset: start.preset,
        color: colors.color,
        ...(colors.dark ? { dark: colors.dark } : {}),
        font: start.font,
        radius: 'md',
        density: 'comfortable',
      },
      home: start.home,
      item: { sourceLinks: 'public-youtube', timestamps: true, attribution: true },
      tracks: [{ id: 'main', slug: 'main', title: start.track, order: 0 }],
    },
    pipeline: {
      publish: { mode: 'manual', requireFit: false, syncOnReanalysis: 'auto', rules: {} },
      mapping: [],
      defaultTrackId: 'main',
      extraction: { mode: 'direct' },
    },
  };
}
