import type { ShowcaseItemV1 } from '@tldr-feed/showcase-contract';

/** What a list shows of an entry, and what `/index.json` gives the browser to filter and search. */
export interface Card {
  key: string;
  slug: string;
  kind: 'article' | 'note';
  title: string;
  dek: string;
  language: string;
  publishedAt: string;
  trackId: string;
  tags: string[];
  featured: boolean;
  cover: { sha256: string; ext: string; width: number; height: number; alt?: string } | null;
  facets: CardFacets;
}

export type CardFacets =
  | null
  | { archetype: 'editorial'; kicker: string | null; readingMinutes: number | null }
  | {
      archetype: 'cookbook';
      mealType: string | null;
      servings: number | null;
      prepMinutes: number | null;
      cookMinutes: number | null;
      /** Grams of protein and what they refer to; null when the entry does not say. */
      proteinG: number | null;
      calories: number | null;
      macroBasis: string | null;
      /** True: the numbers above are an estimate, not the source's own. */
      macrosEstimated: boolean;
      ingredients: string[];
    }
  | {
      archetype: 'academy';
      lane: 'learn' | 'research';
      module: string | null;
      order: number | null;
      difficulty: string | null;
    };

const DEK_MAX = 280;

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

function facetsOf(item: ShowcaseItemV1): CardFacets {
  const extraction = item.extraction;
  if (!extraction) return null;
  if (extraction.archetype === 'editorial') {
    const { kicker, readingMinutes } = extraction.data;
    return { archetype: 'editorial', kicker, readingMinutes };
  }
  if (extraction.archetype === 'cookbook') {
    const data = extraction.data;
    // The source's own numbers win; an estimate is used only when the source gives none.
    const stated = data.sourceMacros;
    const macros =
      stated && (stated.proteinG !== null || stated.calories !== null)
        ? stated
        : data.estimatedMacros;
    return {
      archetype: 'cookbook',
      mealType: data.mealType,
      servings: data.servings,
      prepMinutes: data.prepMinutes,
      cookMinutes: data.cookMinutes,
      proteinG: macros?.proteinG ?? null,
      calories: macros?.calories ?? null,
      macroBasis: macros?.basis ?? null,
      macrosEstimated: macros !== null && macros !== stated,
      ingredients: [...new Set(data.ingredients.map((entry) => entry.name.toLowerCase()))].slice(
        0,
        60,
      ),
    };
  }
  const { lane, module, order, difficulty } = extraction.data;
  return { archetype: 'academy', lane, module, order, difficulty };
}

export function cardOfItem(item: ShowcaseItemV1): Card {
  const cover = item.cover;
  return {
    key: item.key,
    slug: item.slug,
    kind: item.kind,
    title: item.title,
    dek: clip(item.dek, DEK_MAX),
    language: item.language,
    publishedAt: new Date(item.publishedAt).toISOString(),
    trackId: item.trackId,
    tags: item.tags,
    featured: item.featured,
    cover: cover
      ? {
          sha256: cover.sha256,
          ext: cover.ext,
          width: cover.width,
          height: cover.height,
          ...(cover.alt ? { alt: cover.alt } : {}),
        }
      : null,
    facets: facetsOf(item),
  };
}
