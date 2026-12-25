import type { AssetRef, ShowcaseItemV1, TenantStatus } from '@tldr-feed/showcase-contract';
import type { TranscriptSegment } from '../article/transcript.js';
import type { ContentType } from './content-type.js';

/** Mirrors the `showcase_status` enum, which is the public app's tenant status. */
export type ShowcaseStatus = TenantStatus;

/** Mirrors the `showcase_intent` enum. */
export type ItemIntent = 'auto' | 'publish' | 'withhold';

/** Mirrors the `showcase_item_status` enum. */
export type ItemStatus = 'pending' | 'published' | 'review' | 'skipped' | 'withdrawn' | 'failed';

/** `showcase_items.priority`: lower is sooner. */
export const PRIORITY = { withdraw: 1, manual: 10, auto: 20, backfill: 30 } as const;

export type ConfigOrigin = 'agent' | 'user' | 'rollback';
export type DraftStatus = 'queued' | 'running' | 'done' | 'failed';

export interface Showcase {
  id: number;
  /** Its identity in the public app. */
  tenantId: string;
  slug: string;
  status: ShowcaseStatus;
  autoPublish: boolean;
  autoSince: Date | null;
  /** The config revision readers see; null before the first Go live. */
  liveRevision: number | null;
  /** The config revision a preview link shows. */
  previewRevision: number | null;
  configGeneration: number;
  observedConfigGeneration: number;
  /** Null: the public app does not know the showcase yet. */
  pushedRevision: number | null;
  /** The site's public address, once the public app reported it. */
  siteUrl: string | null;
  /** Why the public app refused the showcase (e.g. the subdomain is taken). */
  syncError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Items of a showcase by what an operator has to know about them. */
export interface ItemCounts {
  published: number;
  /** Waiting for the publisher, retries included. */
  pending: number;
  /** Held for a decision: not published, or published with an update waiting. */
  review: number;
  failed: number;
  skipped: number;
  withdrawn: number;
}

export interface ShowcaseSummary extends Showcase {
  /** The site's name in its newest config. */
  name: string;
  sources: number;
  counts: ItemCounts;
}

export interface SourceRef {
  channelId: number;
  /** Null: the whole channel. */
  topicId: number | null;
}

/** A source as the showcase page lists it, with what changed since it was chosen. */
export interface ShowcaseSource extends SourceRef {
  channelTitle: string;
  provider: string;
  /** The topic's current title; null for a whole channel. */
  topicTitle: string | null;
  /** The topic is no longer in the channel's directory. */
  topicHidden: boolean;
}

export interface ConfigRevision {
  revision: number;
  origin: ConfigOrigin;
  note: string | null;
  createdAt: Date;
}

export interface StoredConfig extends ConfigRevision {
  showcaseId: number;
  /** As stored; parse with `parseShowcaseConfig`. */
  config: unknown;
}

export interface ShowcaseDraft {
  id: number;
  showcaseId: number;
  brief: string;
  baseRevision: number | null;
  provider: string;
  model: string;
  status: DraftStatus;
  error: string | null;
  resultRevision: number | null;
  createdAt: Date;
  finishedAt: Date | null;
}

/** A draft being written; `claimToken` fences the writes of a stalled run. */
export interface DraftClaim {
  id: number;
  showcaseId: number;
  brief: string;
  baseRevision: number | null;
  provider: string;
  model: string;
  claimToken: number;
  attempts: number;
}

/** What an entry says before its key and revision: the part a showcase derives and edits. */
export type ItemContent = Omit<ShowcaseItemV1, 'revision' | 'key'>;

/** What the extraction model answered about one post. */
export interface ExtractionVerdict {
  /** `match` null: the model could not tell. */
  fit: { match: boolean | null; reason: string };
  trackId: string | null;
  tags: string[];
  /** Archetype data, already checked against the archetype's schema; null: none usable. */
  extracted: unknown;
  warnings: string[];
}

/**
 * `showcase_items.derived`: the entry as last built from the post, and the extraction model's
 * last answer (which `derived_input_hash` is the key of, so it is asked once per content).
 */
export interface DerivedItem {
  /** Null: nothing was built yet (the entry was held back before). */
  item: ItemContent | null;
  /** `sourceHashOf` the post `item` was built from. */
  sourceHash: string | null;
  /** Null: no model was asked (direct mode). `error`: it was asked and gave nothing usable. */
  extraction: ExtractionVerdict | { error: string } | null;
}

/** `showcase_items.asset_map`: images prepared for an entry, by where they came from. */
export type AssetMap = Record<string, AssetRef>;

/** Fields an operator set by hand; they replace the derived ones at every publication. */
export interface ItemOverrides {
  title?: string;
  dek?: string;
  slug?: string;
  trackId?: string;
  tags?: string[];
  featured?: boolean;
  cover?: AssetRef | null;
  /** Merged into the archetype data, field by field. */
  extraction?: Record<string, unknown>;
}

/** A ledger row as lists show it. */
export interface ShowcaseItem {
  showcaseId: number;
  itemKey: string;
  postId: number | null;
  /** The post's title, or the published one once the post is gone. */
  title: string;
  intent: ItemIntent;
  status: ItemStatus;
  frozen: boolean;
  updateAvailable: boolean;
  manualException: boolean;
  overrides: ItemOverrides;
  skipReason: string | null;
  error: string | null;
  /** The public app holds a copy. */
  live: boolean;
  /** The publisher still has work on it. */
  dirty: boolean;
  /** A worker holds it right now. */
  running: boolean;
  attempts: number;
  retryAt: Date | null;
  queuedAt: Date;
  lastPublishedAt: Date | null;
  /** Readable URL part of the published entry. */
  publishedSlug: string | null;
  /** The entry's public address while the public app holds it. */
  publicUrl: string | null;
}

/** A row of the publishing jobs list: an item with work, or one that needs attention. */
export interface PublishingJob extends ShowcaseItem {
  showcaseSlug: string;
  /** `queued`, `running`, `retrying`, `failed` or `review`. */
  state: 'queued' | 'running' | 'retrying' | 'failed' | 'review';
}

/** What a post's Publish button shows for one showcase. */
export interface PublishBadge {
  postId: number;
  showcaseId: number;
  slug: string;
  showcaseStatus: ShowcaseStatus;
  /** Null: the post has no row in this showcase yet. */
  itemKey: string | null;
  intent: ItemIntent | null;
  status: ItemStatus | null;
  live: boolean;
  dirty: boolean;
  updateAvailable: boolean;
}

/** The showcase a claimed item belongs to, as the publisher needs it. */
export interface ClaimedShowcase {
  id: number;
  tenantId: string;
  slug: string;
  status: ShowcaseStatus;
  siteUrl: string | null;
}

/** An item taken by a publisher; `claimToken` fences its writes, `generation` is what it sends. */
export interface ItemClaim {
  showcaseId: number;
  itemKey: string;
  claimToken: number;
  /** The generation at the claim: the revision of every write of this run. */
  generation: number;
  attempts: number;
  postId: number | null;
  intent: ItemIntent;
  frozen: boolean;
  manualException: boolean;
  status: ItemStatus;
  overrides: ItemOverrides;
  derived: DerivedItem | null;
  derivedInputHash: string | null;
  assetMap: AssetMap | null;
  remoteRevision: number | null;
  payloadHash: string | null;
  publishedHash: string | null;
  publishedSlug: string | null;
  showcase: ClaimedShowcase;
  /** The showcase's active config as stored. */
  config: unknown;
}

/** What rules are decided on, as SQL and the publisher both compute it. */
export interface RuleFacts {
  postId: number;
  channelId: number;
  topicId: number | null;
  categoryIds: number[];
  contentTypes: ContentType[];
  hasArticle: boolean;
  /** Length of the analysis text, in code points. */
  chars: number;
  /** Which of the phrases asked about occur in the post text or its analysis, lowercase. */
  excluded: string[];
  /** The post's channel or topic is a source of the showcase. */
  member: boolean;
}

/** What the publisher reads about a post besides the post itself. */
export interface PostContext {
  channel: {
    id: number;
    provider: string;
    externalId: string;
    handle: string;
    url: string;
    title: string;
  };
  topicTitle: string | null;
  categoryIds: number[];
  member: boolean;
  /** Only when asked for. */
  transcript: TranscriptSegment[] | null;
}

/** A showcase whose public copy is behind: what to send, and what was sent before. */
export interface TenantSync {
  id: number;
  tenantId: string;
  slug: string;
  status: ShowcaseStatus;
  configGeneration: number;
  pushedRevision: number | null;
  pushedSlug: string | null;
  pushedStatus: ShowcaseStatus | null;
  pushedLiveSite: string | null;
  pushedPreviewSite: string | null;
  /** The configs as stored; null when the showcase has none for that channel. */
  liveConfig: unknown;
  previewConfig: unknown;
}

/** What the public app holds of a showcase after a push. */
export interface TenantPushed {
  revision: number;
  slug: string;
  status: ShowcaseStatus;
  /** Digests of the pushed configs' public halves. */
  liveSite: string | null;
  previewSite: string | null;
  siteUrl: string | null;
}

/** The outcome of one push of a showcase, as the ledger records it. */
export interface TenantPush {
  id: number;
  /** The generation the push was made for; a showcase changed since keeps its record. */
  generation: number;
  /** Null: the public app still does not know the showcase. */
  pushed: TenantPushed | null;
  /** All of the generation went through (or cannot, see `syncError`). */
  caughtUp: boolean;
  /** Why the public app refused it for good. */
  syncError: string | null;
  /** The public app holds this revision already: the next push goes above it. */
  raiseAbove: number | null;
}

/** A ledger row as Verify compares it with the public app. */
export interface LedgerEntry {
  itemKey: string;
  postId: number | null;
  intent: ItemIntent;
  status: ItemStatus;
  remoteRevision: number | null;
  publishedHash: string | null;
  dirty: boolean;
}

/** An analyzed post an agent sees when it drafts a configuration. */
export interface SamplePost extends RuleFacts {
  title: string;
  /** The start of its analysis. */
  excerpt: string;
  publishedAt: Date;
}

/** What an agent is told about a showcase's sources to draft its configuration. */
export interface DraftEvidence {
  slug: string;
  channels: { id: number; title: string; provider: string; handle: string }[];
  topics: { channelId: number; topicId: number; title: string; posts: number; source: boolean }[];
  categories: { id: number; name: string; description: string }[];
  samples: SamplePost[];
}
