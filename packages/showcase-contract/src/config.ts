import { z } from 'zod';
import { type Issue, assetRef, plainText } from './primitives.js';
import { ENTRY_SLUG_PATTERN } from './slug.js';
import { theme, themeIssues } from './theme.js';

/** The layouts the public app ships; a showcase selects one, it never stores markup or styles. */
export const ARCHETYPE_IDS = ['editorial', 'cookbook', 'academy'] as const;
export type ArchetypeId = (typeof ARCHETYPE_IDS)[number];
export const ARCHETYPE_VERSION = 1;
export const ARCHETYPES: readonly { id: ArchetypeId; version: number }[] = ARCHETYPE_IDS.map(
  (id) => ({ id, version: ARCHETYPE_VERSION }),
);

const trackId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'must be 1–40 lowercase letters, digits, - or _');
const limit = z.number().int().min(1).max(24);

export const homeBlock = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('hero') }),
  z.strictObject({ type: z.literal('featured'), limit }),
  z.strictObject({ type: z.literal('trackGrid') }),
  z.strictObject({ type: z.literal('trackRail'), trackId, limit }),
  z.strictObject({ type: z.literal('latest'), limit }),
  z.strictObject({ type: z.literal('search') }),
  z.strictObject({ type: z.literal('about') }),
]);
export type HomeBlock = z.infer<typeof homeBlock>;

export const track = z.strictObject({
  id: trackId,
  slug: z.string().max(40).regex(ENTRY_SLUG_PATTERN, 'must be lowercase words joined by hyphens'),
  title: plainText(80, 1),
  description: plainText(400).optional(),
  order: z.number().int().min(0).max(10_000),
});
export type Track = z.infer<typeof track>;

export const SOURCE_LINK_MODES = ['none', 'public-youtube', 'all'] as const;

/** The public half of a showcase's configuration: everything the public app needs to render it. */
export const siteConfig = z.strictObject({
  name: plainText(80, 1),
  tagline: plainText(200),
  about: plainText(4000),
  /** BCP-47 language tag of the site's own words. */
  locale: z.string().regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/, 'must be a BCP-47 tag'),
  logo: assetRef.nullable(),
  /** False: `noindex`, and `robots.txt` disallows everything. */
  indexable: z.boolean(),
  archetype: z.strictObject({ id: z.enum(ARCHETYPE_IDS), version: z.literal(ARCHETYPE_VERSION) }),
  theme,
  home: z.array(homeBlock).min(1).max(12),
  item: z.strictObject({
    /** Links back to the source: none, only public YouTube videos, or every source. */
    sourceLinks: z.enum(SOURCE_LINK_MODES),
    timestamps: z.boolean(),
    /** Whether the source channel is named. */
    attribution: z.boolean(),
  }),
  tracks: z.array(track).min(1).max(60),
});
export type SiteConfig = z.infer<typeof siteConfig>;

const idList = z.array(z.number().int().positive()).max(200);

export const RULE_CONTENT_TYPES = ['text', 'image', 'video', 'audio'] as const;
export const EXTRACTION_PROVIDERS = ['claude-code', 'codex'] as const;

/** Deterministic conditions a post must meet to be published automatically. */
export const publishRules = z.strictObject({
  topicAllow: idList.optional(),
  topicDeny: idList.optional(),
  categoryAny: idList.optional(),
  categoryDeny: idList.optional(),
  contentTypes: z.array(z.enum(RULE_CONTENT_TYPES)).min(1).optional(),
  requireArticle: z.boolean().optional(),
  minChars: z.number().int().min(0).max(100_000).optional(),
  textExcludes: z.array(plainText(200, 1)).max(50).optional(),
});
export type PublishRules = z.infer<typeof publishRules>;

/** The private half: how posts are chosen and prepared. It never leaves the private app. */
export const pipelineConfig = z.strictObject({
  publish: z.strictObject({
    mode: z.enum(['manual', 'auto']),
    /** Only posts published from this time on are published automatically. */
    autoSince: z.iso.datetime({ offset: true }).optional(),
    /** Also ask the extraction model whether the post belongs on the site. */
    requireFit: z.boolean(),
    fitCriteria: plainText(2000).optional(),
    /** A reanalyzed post: republish, hold for review, or keep the published version. */
    syncOnReanalysis: z.enum(['auto', 'review', 'ignore']),
    rules: publishRules,
  }),
  /** The first matching entry gives a post its track and extra tags. */
  mapping: z
    .array(
      z.strictObject({
        when: z.strictObject({
          topicIds: idList.optional(),
          categoryIds: idList.optional(),
          channelId: z.number().int().positive().optional(),
        }),
        trackId,
        tags: z.array(plainText(40, 1)).max(10).optional(),
      }),
    )
    .max(100),
  defaultTrackId: trackId,
  extraction: z.strictObject({
    /** `direct`: the stored analysis as it is; `structured_llm`: one model call per post. */
    mode: z.enum(['direct', 'structured_llm']),
    provider: z.enum(EXTRACTION_PROVIDERS).optional(),
    model: plainText(100, 1).optional(),
    promptAddendum: plainText(4000).optional(),
  }),
});
export type PipelineConfig = z.infer<typeof pipelineConfig>;

export const SHOWCASE_CONFIG_VERSION = 1;

export const showcaseConfigV1 = z.strictObject({
  schemaVersion: z.literal(SHOWCASE_CONFIG_VERSION),
  site: siteConfig,
  pipeline: pipelineConfig,
});
export type ShowcaseConfigV1 = z.infer<typeof showcaseConfigV1>;

function duplicates(values: string[]): string[] {
  return [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];
}

/** What is wrong with a well-shaped public config: unreadable colors, tracks that do not exist. */
export function siteIssues(site: SiteConfig, path = 'site'): Issue[] {
  const issues = themeIssues(site.theme, `${path}.theme`);
  const ids = new Set(site.tracks.map((entry) => entry.id));
  for (const id of duplicates(site.tracks.map((entry) => entry.id)))
    issues.push({ path: `${path}.tracks`, message: `track id "${id}" is used more than once` });
  for (const slug of duplicates(site.tracks.map((entry) => entry.slug)))
    issues.push({ path: `${path}.tracks`, message: `track slug "${slug}" is used more than once` });
  site.home.forEach((block, index) => {
    if (block.type === 'trackRail' && !ids.has(block.trackId))
      issues.push({
        path: `${path}.home.${index}.trackId`,
        message: `track "${block.trackId}" does not exist`,
      });
  });
  return issues;
}

/** What is wrong with a well-shaped config as a whole; empty when it can be saved. */
export function configIssues(config: ShowcaseConfigV1): Issue[] {
  const issues = siteIssues(config.site);
  const ids = new Set(config.site.tracks.map((entry) => entry.id));
  const { publish, mapping, defaultTrackId, extraction } = config.pipeline;
  if (!ids.has(defaultTrackId))
    issues.push({
      path: 'pipeline.defaultTrackId',
      message: `track "${defaultTrackId}" does not exist`,
    });
  mapping.forEach((entry, index) => {
    if (!ids.has(entry.trackId))
      issues.push({
        path: `pipeline.mapping.${index}.trackId`,
        message: `track "${entry.trackId}" does not exist`,
      });
  });
  if (extraction.mode === 'structured_llm' && !(extraction.provider && extraction.model))
    issues.push({
      path: 'pipeline.extraction',
      message: 'structured_llm extraction needs a provider and a model',
    });
  if (publish.requireFit && extraction.mode !== 'structured_llm')
    issues.push({
      path: 'pipeline.publish.requireFit',
      message: 'the fit check is part of structured_llm extraction; set extraction.mode to it',
    });
  if (publish.requireFit && !publish.fitCriteria?.trim())
    issues.push({
      path: 'pipeline.publish.fitCriteria',
      message: 'the fit check needs criteria',
    });
  return issues;
}

/** Shape and consistency in one step: the parsed config, or every problem found. */
export function parseShowcaseConfig(
  value: unknown,
): { ok: true; config: ShowcaseConfigV1 } | { ok: false; issues: Issue[] } {
  const parsed = showcaseConfigV1.safeParse(value);
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    };
  const issues = configIssues(parsed.data);
  return issues.length > 0 ? { ok: false, issues } : { ok: true, config: parsed.data };
}
