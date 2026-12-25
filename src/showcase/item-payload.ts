import {
  ARCHETYPE_VERSION,
  type AssetRef,
  ENTRY_SLUG_MAX,
  ENTRY_SLUG_PATTERN,
  type ShowcaseConfigV1,
  assetRef,
  entrySlug,
  plainText,
} from '@tldr-feed/showcase-contract';
import { canonicalJson, sha256Of } from '@tldr-feed/showcase-contract/node';
import { z } from 'zod';
import { readingMinutes } from '../article/transcript.js';
import type { Post } from '../domain/models.js';
import type {
  ExtractionVerdict,
  ItemContent,
  ItemOverrides,
  PostContext,
} from '../domain/showcase.js';
import { mappedTrack } from './rules.js';

/** Raised when derivation changes what it makes of the same post, so every entry is sent again. */
const DERIVATION_VERSION = 1;

type Section = ItemContent['body']['sections'][number];

/** What the operator may set by hand on one entry. */
export const itemOverrides: z.ZodType<ItemOverrides> = z.strictObject({
  title: plainText(300, 1).optional(),
  dek: plainText(4000).optional(),
  slug: z.string().min(1).max(ENTRY_SLUG_MAX).regex(ENTRY_SLUG_PATTERN).optional(),
  trackId: z.string().min(1).max(40).optional(),
  tags: z.array(plainText(40, 1)).max(20).optional(),
  featured: z.boolean().optional(),
  cover: assetRef.nullable().optional(),
  extraction: z.record(z.string(), z.unknown()).optional(),
}) as z.ZodType<ItemOverrides>;

const clip = (text: string, max: number) => {
  const clean = text.replaceAll('\u0000', '');
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : clean;
};

/**
 * A model's free-text summary as plain text: link targets, emphasis marks and heading marks go,
 * the words stay. Inline `code` is kept, since the public app renders it.
 */
function plain(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/gu, '$1')
    .replace(/(\*\*|__)(.+?)\1/gu, '$2')
    .replace(/^#{1,6}\s+/gmu, '')
    .trim();
}

const TELEGRAM_HOST = /(^|\.)(t\.me|telegram\.me|telegram\.dog)$/u;
const DISCORD_HOST = /(^|\.)(discord|discordapp)\.com$/u;
/**
 * Query parameters that sign a link or let its holder in: storage signatures (S3, Google, Azure,
 * CloudFront), the expiring links of Discord's and Instagram's file servers, tokens and keys.
 */
const SIGNED_PARAMETER =
  /^(x-amz-.+|x-goog-.+|sig|signature|token|access_token|id_token|auth|authorization|key|api_?key|key-pair-id|awsaccesskeyid|googleaccessid|secret|password|jwt|ex|is|hm|oh|oe|expires|policy)$/iu;

/** Whether a link opens only for members or for whoever holds it, so that it must stay private. */
function isPrivateLink(url: URL): boolean {
  // A private chat's message (`t.me/c/<chat>/<message>`) or an invitation.
  if (TELEGRAM_HOST.test(url.hostname) && /^\/(c\/|joinchat\/|\+)/u.test(url.pathname)) return true;
  // A message of a server: readable by its members only.
  if (DISCORD_HOST.test(url.hostname) && url.pathname.startsWith('/channels/')) return true;
  return [...url.searchParams.keys()].some((name) => SIGNED_PARAMETER.test(name));
}

/**
 * A link any reader can follow: `https:` without credentials, and neither a private Telegram or
 * Discord address nor a signed one. Nothing for anything else.
 */
function publicLink(value: string | null | undefined): string | undefined {
  if (!value || value.length > 2000) return undefined;
  try {
    const url = new URL(value);
    const open = url.protocol === 'https:' && !url.username && !url.password;
    return open && !isPrivateLink(url) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The watch page of a public YouTube video the post is, or links to as its only video. */
function youtubeVideo(post: Post): string | undefined {
  const watch = /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/u;
  const videos = post.media.filter((media) => media.contentType === 'video');
  const [video] = videos;
  if (videos.length === 1 && video?.source.kind === 'youtube' && watch.test(video.url))
    return video.url;
  return watch.test(post.url) ? post.url : undefined;
}

/** Albums label what belongs to one of several videos `Video 2 · …`: each has its own clock. */
function videoOf(label: string): { videoNumber?: number; rest: string } {
  const match = /^Video (\d{1,2})(?: · (.*))?$/su.exec(label);
  if (!match) return { rest: label };
  return { videoNumber: Number(match[1]), rest: match[2] ?? '' };
}

/** Positions in a video mean something only when the post has one. */
const isTimed = (post: Post) =>
  post.channelProvider !== 'telegram' ||
  post.media.some(({ contentType }) => contentType === 'video' || contentType === 'audio');

/**
 * Digest of what a post says to a showcase: its text, its analysis and how it is filed. A changed
 * digest means the post was analyzed again (or edited at its source) since the entry was derived.
 */
export function sourceHashOf(post: Post, context: PostContext): string {
  return sha256Of(
    canonicalJson({
      title: post.title,
      text: post.text,
      summary: post.summary,
      article: post.article,
      frames: post.frames.map((frame) => frame.frameId),
      media: post.media.map((media) => [media.contentType, media.url, media.analysis]),
      transcript: context.transcript?.map((segment) => [segment.startMs, segment.text]) ?? null,
      topicId: post.topic?.id ?? null,
      categoryIds: context.categoryIds,
    }),
  );
}

/**
 * Digest of everything an extraction answer depends on: the post (`sourceHashOf`) and the part of
 * the configuration the model is given. The model is asked once per digest.
 */
export function inputHashOf(sourceHash: string, config: ShowcaseConfigV1): string {
  const { extraction, publish } = config.pipeline;
  return sha256Of(
    canonicalJson({
      version: DERIVATION_VERSION,
      sourceHash,
      archetype: config.site.archetype,
      extraction,
      fit: publish.requireFit ? (publish.fitCriteria ?? '') : null,
      tracks: config.site.tracks.map((track) => [track.id, track.title, track.description]),
    }),
  );
}

export interface DeriveInput {
  post: Post;
  context: PostContext;
  config: ShowcaseConfigV1;
  /** The article's frames that can be published, by frame id. */
  figures: ReadonlyMap<string, AssetRef>;
  /** A picture for a post whose article shows none. */
  cover: AssetRef | null;
  /** The extraction model's answer; null when none was asked or none is usable. */
  verdict: ExtractionVerdict | null;
}

/**
 * The entry a post becomes on a showcase, before anything set by hand. It carries what a reader
 * may see and nothing else: no ids of this database, no prompts, no transcript, and of the
 * original text only what the analysis retells.
 */
export function buildItem(input: DeriveInput): ItemContent {
  const { post, context, config, figures, verdict } = input;
  const { site, pipeline } = config;
  const { article } = post;
  const timed = isTimed(post);
  const summary = plain(post.summary ?? '');
  const paragraphs = summary.split(/\n{2,}/u).map((part) => part.trim());

  const sections: Section[] = (article?.sections ?? []).slice(0, 200).map((section) => {
    const { videoNumber, rest } = videoOf(section.heading);
    const asset = section.figure && figures.get(section.figure.frameId);
    return {
      heading: clip(rest, 300),
      ...(timed ? { atMs: section.atMs } : {}),
      ...(videoNumber === undefined ? {} : { videoNumber }),
      paragraphs: section.paragraphs.slice(0, 200).map((text) => clip(text, 20_000)),
      ...(asset && section.figure
        ? {
            figure: {
              ...asset,
              ...(section.figure.alt ? { alt: clip(section.figure.alt, 500) } : {}),
              ...(section.figure.caption ? { caption: clip(section.figure.caption, 1000) } : {}),
              ...(timed ? { atMs: section.figure.atMs } : {}),
            },
          }
        : {}),
    };
  });
  // A post without an article is a note: its summary's first paragraph leads, the rest follows.
  if (!article && paragraphs.length > 1)
    sections.push({
      heading: '',
      paragraphs: paragraphs.slice(1, 201).map((text) => clip(text, 20_000)),
    });

  const takeaways = (article?.takeaways ?? [])
    .filter((item) => item.text.trim())
    .slice(0, 50)
    .map((item) => {
      const { videoNumber, rest } = videoOf(item.label);
      return {
        label: clip(rest, 120),
        text: clip(item.text, 2000),
        ...(timed ? { atMs: item.atMs } : {}),
        ...(videoNumber === undefined ? {} : { videoNumber }),
      };
    });

  const dek = clip(article ? article.dek : (paragraphs[0] ?? ''), 4000);
  const line = (dek.split('\n')[0] ?? '').trim();
  // A note is named by its first sentence.
  const firstLine = /^.*?[.!?…](?=\s|$)/u.exec(line)?.[0] ?? line;
  const title = clip(
    post.title?.trim() || article?.title || firstLine || 'Untitled',
    article ? 300 : 120,
  );

  const figure = sections.find((section) => section.figure)?.figure;
  const cover = figure
    ? {
        sha256: figure.sha256,
        ext: figure.ext,
        width: figure.width,
        height: figure.height,
        ...(figure.alt ? { alt: figure.alt } : {}),
      }
    : input.cover;

  const mapped = mappedTrack(pipeline, {
    channelId: post.channelId,
    topicId: post.topic?.id ?? null,
    categoryIds: context.categoryIds,
  });
  const tracks = new Set(site.tracks.map((track) => track.id));
  const suggested = verdict?.trackId && tracks.has(verdict.trackId) ? verdict.trackId : null;
  const tags = new Map<string, string>();
  for (const tag of [...(mapped?.tags ?? []), ...(verdict?.tags ?? [])]) {
    const text = clip(tag.trim(), 40);
    if (text && !tags.has(text.toLowerCase())) tags.set(text.toLowerCase(), text);
  }

  const video = youtubeVideo(post);
  const links =
    site.item.sourceLinks === 'none'
      ? {}
      : site.item.sourceLinks === 'public-youtube'
        ? { url: video, videoUrl: video }
        : { url: publicLink(post.url), videoUrl: video };

  const extraction =
    verdict?.extracted !== null && verdict?.extracted !== undefined
      ? { archetype: site.archetype.id, version: ARCHETYPE_VERSION, data: verdict.extracted }
      : pipeline.extraction.mode === 'direct' && site.archetype.id === 'editorial' && article
        ? {
            archetype: 'editorial' as const,
            version: ARCHETYPE_VERSION,
            data: { kicker: null, pullQuote: null, readingMinutes: readingMinutes(article) },
          }
        : null;

  return {
    slug: entrySlug(title),
    kind: article ? 'article' : 'note',
    title,
    dek,
    language: clip(article?.language || site.locale, 35),
    publishedAt: post.publishedAt.toISOString(),
    trackId: mapped?.trackId ?? suggested ?? pipeline.defaultTrackId,
    tags: [...tags.values()].slice(0, 20),
    featured: false,
    source: {
      provider: post.channelProvider,
      channelTitle: site.item.attribution ? clip(context.channel.title, 200) : '',
      ...(links.url ? { url: links.url } : {}),
      ...(links.videoUrl ? { videoUrl: links.videoUrl } : {}),
    },
    cover: cover ?? null,
    body: { sections, takeaways },
    extraction: extraction as ItemContent['extraction'],
    searchText: clip(
      [
        dek,
        ...takeaways.map((item) => item.text),
        ...sections.flatMap((section) => [section.heading, ...section.paragraphs]),
      ]
        .filter(Boolean)
        .join('\n'),
      200_000,
    ),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `patch` over `base`: objects merge member by member, anything else is replaced. */
function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isRecord(base) || !isRecord(patch)) return patch;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = deepMerge(base[key], value);
  }
  return merged;
}

/**
 * The entry as published: what was set by hand replaces what was derived, and archetype fields are
 * merged one by one. A new title also renames the URL part unless that was set too.
 */
export function applyOverrides(item: ItemContent, overrides: ItemOverrides): ItemContent {
  const { extraction, ...fields } = overrides;
  const set = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  const next: ItemContent = { ...item, ...set };
  if (fields.title !== undefined && fields.slug === undefined) next.slug = entrySlug(fields.title);
  if (extraction && next.extraction)
    next.extraction = {
      ...next.extraction,
      data: deepMerge(next.extraction.data, extraction),
    } as ItemContent['extraction'];
  return next;
}
