import {
  type AssetRef,
  type HomeBlock,
  type ShowcaseConfigV1,
  THEME_COLOR_KEYS,
  type ThemeColors,
} from '@tldr-feed/showcase-contract';
import type { ItemOverrides, PublishBadge, ShowcaseSource, SourceRef } from '../domain/showcase.js';
import type { SourceTopic } from '../showcase/showcase-service.js';

/** A form as Hono parses it with `all`: a field sent several times is an array. */
export type FormBody = Record<string, string | File | (string | File)[]>;

/** The first value of a field, trimmed; empty when it was not sent. */
export function field(body: FormBody, key: string): string {
  const value = [body[key] ?? ''].flat()[0];
  return typeof value === 'string' ? value.trim() : '';
}

/** Every non-empty value of a field (a multiple select, checkboxes of one name). */
function fieldList(body: FormBody, key: string): string[] {
  return [body[key] ?? []]
    .flat()
    .flatMap((value) => (typeof value === 'string' && value.trim() ? [value.trim()] : []));
}

/** An uploaded file; null when none was chosen. */
export function fieldFile(body: FormBody, key: string): File | null {
  const value = [body[key] ?? []].flat().find((item) => typeof item !== 'string');
  return value && typeof value !== 'string' && value.size > 0 ? value : null;
}

/**
 * The rows of a list editor: fields named `<prefix>.<row>.<name>`, in the order the rows stand in
 * the form (rows are added and moved in the browser, so their tokens say nothing).
 */
function formRows(body: FormBody, prefix: string): FormBody[] {
  const rows = new Map<string, FormBody>();
  for (const [key, value] of Object.entries(body)) {
    if (!key.startsWith(`${prefix}.`)) continue;
    const [token = '', ...name] = key.slice(prefix.length + 1).split('.');
    if (!token || name.length === 0) continue;
    const row = rows.get(token) ?? {};
    row[name.join('.')] = value;
    rows.set(token, row);
  }
  return [...rows.values()];
}

const number = (value: string): number | undefined => (value === '' ? undefined : Number(value));
const ids = (values: string[]): number[] => values.map(Number);

/**
 * An optional text or list as a form sends it. Empty means "not set", written the way the stored
 * configuration wrote it, so saving an untouched form changes nothing.
 */
function optional<T extends string | unknown[]>(value: T, stored: T | undefined): T | undefined {
  if (value.length > 0) return value;
  return stored !== undefined && stored.length === 0 ? stored : undefined;
}

/**
 * The choices of a multiple select or a group of checkboxes, which come in the order the form
 * lists them: the same choices as stored keep the stored order.
 */
function chosen<T>(values: T[], stored: T[] | undefined): T[] | undefined {
  const same =
    stored !== undefined &&
    stored.length === values.length &&
    values.every((value) => stored.includes(value));
  return same ? stored : optional(values, stored);
}

const lines = (value: string): string[] =>
  value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);

const commaList = (value: string): string[] =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

function colors(body: FormBody, prefix: string, fallback: ThemeColors): ThemeColors {
  return Object.fromEntries(
    THEME_COLOR_KEYS.map((key) => [
      key,
      field(body, `${prefix}.${key}`).toLowerCase() || fallback[key],
    ]),
  ) as ThemeColors;
}

function homeBlock(row: FormBody): HomeBlock {
  const type = field(row, 'type');
  const limit = number(field(row, 'limit')) ?? 6;
  if (type === 'featured' || type === 'latest') return { type, limit };
  if (type === 'trackRail') return { type, trackId: field(row, 'trackId'), limit };
  return { type } as HomeBlock;
}

/**
 * The configuration the Design & Taxonomy form describes: the stored one with its public half
 * replaced. `logo` undefined keeps the stored logo. The result is as the operator typed it; saving
 * validates it.
 */
export function designFromForm(
  base: ShowcaseConfigV1,
  body: FormBody,
  logo?: AssetRef | null,
): ShowcaseConfigV1 {
  type Site = ShowcaseConfigV1['site'];
  const { site } = base;
  const described = new Map(site.tracks.map((track) => [track.id, track.description]));
  return {
    ...base,
    site: {
      ...site,
      name: field(body, 'name'),
      tagline: field(body, 'tagline'),
      about: field(body, 'about'),
      locale: field(body, 'locale'),
      logo: logo === undefined ? site.logo : logo,
      indexable: field(body, 'indexable') !== '',
      archetype: { ...site.archetype, id: field(body, 'archetype') as Site['archetype']['id'] },
      theme: {
        preset: field(body, 'preset') as Site['theme']['preset'],
        color: colors(body, 'color', site.theme.color),
        ...(field(body, 'dark')
          ? { dark: colors(body, 'dark', site.theme.dark ?? site.theme.color) }
          : {}),
        font: {
          heading: field(body, 'font.heading') as Site['theme']['font']['heading'],
          body: field(body, 'font.body') as Site['theme']['font']['body'],
        },
        radius: field(body, 'radius') as Site['theme']['radius'],
        density: field(body, 'density') as Site['theme']['density'],
      },
      home: formRows(body, 'home').map(homeBlock),
      item: {
        sourceLinks: field(body, 'sourceLinks') as Site['item']['sourceLinks'],
        timestamps: field(body, 'timestamps') !== '',
        attribution: field(body, 'attribution') !== '',
      },
      tracks: formRows(body, 'tracks').map((row) => {
        const id = field(row, 'id');
        const description = optional(field(row, 'description'), described.get(id));
        return {
          id,
          slug: field(row, 'slug'),
          title: field(row, 'title'),
          ...(description === undefined ? {} : { description }),
          order: number(field(row, 'order')) ?? 0,
        };
      }),
    },
  };
}

/** A stored instant as a `datetime-local` field shows it: UTC, to the minute. */
export const utcMinutes = (iso: string | undefined): string => {
  const time = iso ? new Date(iso).getTime() : Number.NaN;
  return Number.isNaN(time) ? '' : new Date(time).toISOString().slice(0, 16);
};

/** Drops the keys a form left unset, so the configuration has no `undefined` in it. */
function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

/**
 * The configuration the Rules & Extraction form describes: the stored one with its private half
 * replaced. What the form leaves as it was stays byte for byte, so nothing is derived again for a
 * save that changed nothing.
 */
export function rulesFromForm(base: ShowcaseConfigV1, body: FormBody): ShowcaseConfigV1 {
  type Pipeline = ShowcaseConfigV1['pipeline'];
  const { publish, extraction, mapping } = base.pipeline;
  const { rules } = publish;
  const since = field(body, 'autoSince');
  const sinceDate = new Date(`${since}Z`);
  const autoSince =
    since === utcMinutes(publish.autoSince)
      ? publish.autoSince
      : Number.isNaN(sinceDate.getTime())
        ? since
        : sinceDate.toISOString();
  const requireArticle = field(body, 'requireArticle') !== '';
  const mode = field(body, 'extractionMode') as Pipeline['extraction']['mode'];
  const model = field(body, 'model');
  return {
    ...base,
    pipeline: {
      publish: compact({
        mode: field(body, 'mode') as Pipeline['publish']['mode'],
        autoSince: autoSince || undefined,
        requireFit: field(body, 'requireFit') !== '',
        fitCriteria: optional(field(body, 'fitCriteria'), publish.fitCriteria),
        syncOnReanalysis: field(
          body,
          'syncOnReanalysis',
        ) as Pipeline['publish']['syncOnReanalysis'],
        rules: compact({
          topicAllow: chosen(ids(fieldList(body, 'topicAllow')), rules.topicAllow),
          topicDeny: chosen(ids(fieldList(body, 'topicDeny')), rules.topicDeny),
          categoryAny: chosen(ids(fieldList(body, 'categoryAny')), rules.categoryAny),
          categoryDeny: chosen(ids(fieldList(body, 'categoryDeny')), rules.categoryDeny),
          contentTypes: chosen(
            fieldList(body, 'contentTypes') as NonNullable<typeof rules.contentTypes>,
            rules.contentTypes,
          ),
          requireArticle:
            requireArticle || rules.requireArticle === false ? requireArticle : undefined,
          minChars: number(field(body, 'minChars')),
          textExcludes: optional(lines(field(body, 'textExcludes')), rules.textExcludes),
        }),
      }),
      mapping: formRows(body, 'mapping').map((row, index) => {
        const stored = mapping[index];
        return compact({
          when: compact({
            topicIds: chosen(ids(fieldList(row, 'topicIds')), stored?.when.topicIds),
            categoryIds: chosen(ids(fieldList(row, 'categoryIds')), stored?.when.categoryIds),
            channelId: number(field(row, 'channelId')),
          }),
          trackId: field(row, 'trackId'),
          tags: optional(commaList(field(row, 'tags')), stored?.tags),
        });
      }),
      defaultTrackId: field(body, 'defaultTrackId'),
      extraction: compact({
        mode,
        // The picker always names an agent: it only counts once a model is chosen for it.
        provider: (model || mode === 'structured_llm'
          ? field(body, 'provider') || undefined
          : extraction.provider) as Pipeline['extraction']['provider'],
        model: model || undefined,
        promptAddendum: optional(field(body, 'promptAddendum'), extraction.promptAddendum),
      }),
    },
  };
}

/** The sources a list editor's rows name: a channel as a whole, or one topic of it. */
export function sourcesFromForm(body: FormBody): SourceRef[] {
  return formRows(body, 'source').flatMap((row) => {
    const channelId = Number(field(row, 'channel'));
    const topic = field(row, 'topic');
    if (!Number.isSafeInteger(channelId) || channelId <= 0) return [];
    return [{ channelId, topicId: topic ? Number(topic) : null }];
  });
}

/**
 * What the overrides editor sets by hand; an empty field is left to the post. `cover` is the image
 * uploaded with the form, if any. Returns the problem as text when the archetype fields are not a
 * JSON object.
 */
export function overridesFromForm(
  body: FormBody,
  current: ItemOverrides,
  cover: AssetRef | null,
): ItemOverrides | string {
  const overrides: ItemOverrides = {};
  for (const key of ['title', 'dek', 'slug', 'trackId'] as const) {
    const value = field(body, key);
    if (value) overrides[key] = value;
  }
  const tags = commaList(field(body, 'tags'));
  if (tags.length > 0) overrides.tags = tags;
  const featured = field(body, 'featured');
  if (featured) overrides.featured = featured === 'yes';
  const coverChoice = field(body, 'cover');
  if (cover) overrides.cover = cover;
  else if (coverChoice === 'none') overrides.cover = null;
  else if (coverChoice === 'keep' && current.cover) overrides.cover = current.cover;
  const extraction = field(body, 'extraction');
  if (extraction) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(extraction);
    } catch (error) {
      return `Archetype fields are not valid JSON: ${(error as Error).message}`;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      return 'Archetype fields must be a JSON object';
    overrides.extraction = parsed as Record<string, unknown>;
  }
  return overrides;
}

/** What a post's Publish button shows for one showcase. */
export type PublishState = 'none' | 'pending' | 'published' | 'review' | 'failed' | 'withdrawing';

export function publishState(badge: PublishBadge): PublishState {
  if (badge.itemKey === null) return 'none';
  if (badge.live && badge.intent === 'withhold') return 'withdrawing';
  if (badge.status === 'failed') return 'failed';
  if (badge.live) return 'published';
  if (badge.status === 'review') return 'review';
  return badge.dirty && badge.intent !== 'withhold' ? 'pending' : 'none';
}

/**
 * Where the topics a configuration names no longer match the channels: a source topic that left
 * its channel's directory, a rule or mapping naming a topic that is gone, and source topics no
 * mapping gives a track.
 */
export function topicDrift(
  config: ShowcaseConfigV1,
  sources: ShowcaseSource[],
  topics: SourceTopic[],
): string[] {
  const hints: string[] = [];
  const known = new Map(topics.map((topic) => [topic.topicId, topic]));
  const name = (id: number) => known.get(id)?.title ?? `#${id}`;
  const trackTitle = (id: string) =>
    config.site.tracks.find((track) => track.id === id)?.title ?? id;
  for (const source of sources)
    if (source.topicId !== null && source.topicHidden)
      hints.push(
        `Source topic “${source.topicTitle ?? `#${source.topicId}`}” is no longer listed in ${source.channelTitle}`,
      );
  const { rules } = config.pipeline.publish;
  const gone = (id: number) => known.get(id)?.visible !== true;
  for (const [label, list] of [
    ['The allowed topics name', rules.topicAllow],
    ['The excluded topics name', rules.topicDeny],
  ] as const)
    for (const id of list ?? [])
      if (gone(id)) hints.push(`${label} “${name(id)}”, which is no longer listed`);
  const mapped = new Set<number>();
  for (const entry of config.pipeline.mapping)
    for (const id of entry.when.topicIds ?? []) {
      mapped.add(id);
      if (gone(id))
        hints.push(
          `Track “${trackTitle(entry.trackId)}” is mapped from “${name(id)}”, which is no longer listed`,
        );
    }
  if (mapped.size > 0)
    for (const source of sources)
      if (source.topicId !== null && !source.topicHidden && !mapped.has(source.topicId))
        hints.push(
          `Topic “${source.topicTitle ?? `#${source.topicId}`}” has no track of its own: it goes to “${trackTitle(config.pipeline.defaultTrackId)}”`,
        );
  return hints;
}
