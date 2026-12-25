import {
  type ArchetypeId,
  type AssetRef,
  ITEM_KEY_PATTERN,
  type Issue,
  type PlatformResponse,
  type PreviewLinkResponse,
  type PublishRules,
  SHOWCASE_CONFIG_VERSION,
  type ShowcaseConfigV1,
  type TenantStateResponse,
  contractSupported,
  parseShowcaseConfig,
  showcaseItemV1,
  slugProblem,
} from '@tldr-feed/showcase-contract';
import { canonicalJson } from '@tldr-feed/showcase-contract/node';
import type { BackfillFilter, ItemFilter, ShowcaseRepo } from '../db/showcase-repo.js';
import {
  type ConfigOrigin,
  type ConfigRevision,
  type DerivedItem,
  type ItemContent,
  type ItemCounts,
  PRIORITY,
  type PublishBadge,
  type PublishingJob,
  type Showcase,
  type ShowcaseDraft,
  type ShowcaseItem,
  type ShowcaseSource,
  type ShowcaseSummary,
  type SourceRef,
} from '../domain/showcase.js';
import { UserError, errorMessage } from '../lib/errors.js';
import { HttpError } from '../lib/http.js';
import { logEvent } from '../lib/log.js';
import type { LlmRegistry } from '../llm/llm-registry.js';
import { applyOverrides, itemOverrides } from './item-payload.js';
import { presetConfig } from './preset-config.js';
import { excludedPhrases, ruleMismatch } from './rules.js';
import {
  ShowcaseApiError,
  type ShowcaseClient,
  ShowcaseUnreachableError,
} from './showcase-client.js';
import type { ShowcaseImages } from './showcase-images.js';
import type { PublisherStats, ShowcasePublisher } from './showcase-publisher.js';

/** Posts a backfill considers when no limit is given, and the most it ever takes at once. */
const BACKFILL_DEFAULT = 500;
const BACKFILL_MAX = 5000;

export interface NewShowcase {
  slug: string;
  /** The site's name; the subdomain when left out. */
  name?: string;
  archetype?: ArchetypeId;
  sources: SourceRef[];
  /** With `agent`: an agent drafts the configuration from this right away. */
  brief?: string;
  agent?: { provider: string; model: string };
}

/** What the public app answered to the connection test. */
export interface ConnectionTest extends PlatformResponse {
  /** Whether this app and the public app share a contract version. */
  compatible: boolean;
}

export interface ShowcaseDetail {
  showcase: Showcase;
  /** Each source with its topic's current title and whether the topic is still listed. */
  sources: ShowcaseSource[];
  /** The newest configuration: what the editor shows and a preview link renders. */
  draft: { revision: number; config: ShowcaseConfigV1 } | null;
  /** What readers see; null before the first Go live. Equal to `draft` when nothing is staged. */
  live: { revision: number; config: ShowcaseConfigV1 } | null;
  /** Revisions newest first. */
  revisions: ConfigRevision[];
  counts: ItemCounts;
  /** The latest agent drafts, newest first; the first one's `status` is what to poll. */
  drafts: ShowcaseDraft[];
}

/** What a changed configuration would do to the entries published by rule. */
export interface ConfigImpact {
  /** Entries that would be published (`+N`). */
  add: number;
  /** Published entries that would be withdrawn (`−M`). */
  remove: number;
  /** Entries derived again, each one model call in `structured_llm` mode. */
  rederive: number;
}

export type SaveResult =
  | { saved: true; revision: number }
  /** The configuration cannot be saved as it is. */
  | { saved: false; issues: Issue[] }
  /** It changes which entries are public: show this, then save again with `confirmImpact`. */
  | { saved: false; impact: ConfigImpact };

export interface SaveOptions {
  note?: string;
  /** The operator saw the impact (see `SaveResult`). */
  confirmImpact?: boolean;
  /**
   * Whether readers get it right away. Default: yes once the showcase went live; a draft showcase
   * only ever shows it in previews. False stages it on a live site.
   */
  publish?: boolean;
}

export interface BackfillPreview {
  /** Posts that would be added. */
  count: number;
  /** Model calls the backfill would make (one per post in `structured_llm` mode, else none). */
  estimatedCompletions: number;
}

/** How the ledger and the public app differ, entry by entry. */
export interface VerifyReport {
  /** What the public app holds of the showcase itself; null: it does not know it. */
  tenant: TenantStateResponse['tenant'] | null;
  /** Its subdomain and status are the ones this app last sent. */
  tenantMatches: boolean;
  /** Published here, absent there. */
  missing: string[];
  /** Served there, not published here; `withdrawUnknown` takes them down. */
  unexpected: string[];
  /** Held by both, at another revision or with other content. */
  differing: string[];
  matching: number;
  /** Rows the publisher still works on: their differences settle by themselves. */
  pending: number;
}

/** An entry as its editor shows it. */
export interface ItemDetail {
  item: ShowcaseItem;
  /** What the post was derived to, before anything set by hand; null: not derived yet. */
  derived: ItemContent | null;
  /** The version the public app holds. */
  published: ItemContent | null;
  /** The model's fit verdict and warnings, when a model was asked. */
  extraction: DerivedItem['extraction'];
}

/** A topic of a source channel; `visible` false: no longer in the channel's directory. */
export interface SourceTopic {
  channelId: number;
  topicId: number;
  title: string;
  visible: boolean;
}

export interface ShowcaseServiceDeps {
  repo: ShowcaseRepo;
  client: Pick<
    ShowcaseClient,
    'isConfigured' | 'platform' | 'previewLink' | 'state' | 'deleteTenant'
  >;
  publisher: Pick<ShowcasePublisher, 'wake' | 'resume' | 'syncNow' | 'stats'>;
  images: Pick<ShowcaseImages, 'add'>;
  llms: Pick<LlmRegistry, 'get'>;
  now?: () => number;
}

/** An answer of the public app, as a message for whoever pressed the button. */
function explained(error: unknown): unknown {
  if (error instanceof ShowcaseApiError) {
    if (error.status === 401 || error.status === 403)
      return new UserError('The showcase refused the ingest key');
    return new UserError(`The showcase answered: ${error.message}`);
  }
  if (error instanceof HttpError || error instanceof UserError) return error;
  if (error instanceof ShowcaseUnreachableError) return new UserError(error.message);
  return new UserError(`The showcase could not be reached: ${errorMessage(error)}`);
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/**
 * Everything the showcase pages do, in one place: each method is one operator action. Changes are
 * written to the ledger and the publisher is told; the public app follows by itself, so nothing
 * here waits for it except the actions that say so.
 */
export class ShowcaseService {
  private readonly repo: ShowcaseRepo;
  private readonly now: () => number;

  constructor(private readonly deps: ShowcaseServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? Date.now;
  }

  /** Admin → Showcase → Test: asks the public app who it is; throws a `UserError` saying why not. */
  async testConnection(): Promise<ConnectionTest> {
    try {
      const platform = await this.deps.client.platform();
      return { ...platform, compatible: contractSupported(platform.contract) };
    } catch (error) {
      throw explained(error);
    }
  }

  /** The publisher's in-memory counters and pause state; no database query. */
  stats(): PublisherStats {
    return this.deps.publisher.stats();
  }

  /** Ends a pause of the publisher (after an outage or a refused key) and looks for work now. */
  retryPublishing(): void {
    this.deps.publisher.resume();
  }

  /** Every showcase with its site name, public address, source count and item counts. */
  list(): Promise<ShowcaseSummary[]> {
    return this.repo.list();
  }

  /** The showcases that take a channel or its topics, for the channel page's button. */
  ofChannel(channelId: number): Promise<{ id: number; slug: string; topicId: number | null }[]> {
    return this.repo.ofChannel(channelId);
  }

  /**
   * Creates a draft showcase on `slug` with a starting configuration (nothing published by itself,
   * no model asked). With a brief and an agent, the agent starts drafting a configuration at once.
   */
  async create(input: NewShowcase): Promise<{ id: number; draftId: number | null }> {
    const slug = input.slug.trim().toLowerCase();
    const problem = slugProblem(slug);
    if (problem === 'reserved') throw new UserError(`"${slug}" is a reserved name`);
    if (problem)
      throw new UserError(
        'A subdomain is 3–32 lowercase letters, digits or hyphens, not starting or ending with a hyphen',
      );
    const sources = checkedSources(input.sources);
    const id = await this.repo.create({
      slug,
      sources,
      config: presetConfig(input.name?.trim() || slug, input.archetype),
      schemaVersion: SHOWCASE_CONFIG_VERSION,
      origin: 'user',
    });
    logEvent('info', 'showcase.created', { showcaseId: id });
    const draftId =
      input.agent && input.brief !== undefined
        ? await this.draftWithAgent(id, { ...input.agent, brief: input.brief })
        : null;
    this.deps.publisher.wake();
    return { id, draftId };
  }

  /** The showcase page: the showcase, its sources, configurations, counts and agent drafts. */
  async detail(id: number): Promise<ShowcaseDetail | null> {
    const [showcase, sources, configs, revisions, counts, drafts] = await Promise.all([
      this.repo.get(id),
      this.repo.sources(id),
      this.repo.configs(id),
      this.repo.revisions(id),
      this.repo.counts(id),
      this.repo.drafts(id),
    ]);
    if (!showcase) return null;
    return {
      showcase,
      sources,
      draft: readConfig(configs.preview),
      live: readConfig(configs.live),
      revisions,
      counts,
      drafts,
    };
  }

  /**
   * Replaces a showcase's sources: whole channels (`topicId` null) or single topics of one. The
   * entries published by rule from a source that is dropped are withdrawn.
   */
  async setSources(id: number, sources: SourceRef[]): Promise<void> {
    const withdrawn = await this.repo.setSources(id, checkedSources(sources));
    if (withdrawn > 0) this.deps.publisher.wake();
  }

  /** Moves the showcase to another subdomain; the public app follows at the next push. */
  async rename(id: number, slug: string): Promise<void> {
    if (slugProblem(slug)) throw new UserError(`"${slug}" cannot be a subdomain`);
    await this.repo.rename(id, slug);
    this.deps.publisher.wake();
  }

  /**
   * Saves a configuration as a new revision. A problem returns `issues` and saves nothing. A
   * change that would publish or withdraw entries returns `impact` and saves nothing, until it is
   * called again with `confirmImpact`. A change to the public half alone is one push per changed
   * channel (preview, and live when readers get it).
   */
  save(id: number, config: unknown, options: SaveOptions = {}): Promise<SaveResult> {
    return this.store(id, config, 'user', options);
  }

  /** What saving `config` would do to the entries published by rule, without saving it. */
  async impact(id: number, config: unknown): Promise<ConfigImpact | { issues: Issue[] }> {
    const parsed = parseShowcaseConfig(config);
    if (!parsed.ok) return { issues: parsed.issues };
    const active = await this.active(id);
    return this.impactOf(id, active?.pipeline.publish.rules ?? {}, parsed.config);
  }

  /** Makes an earlier revision current again, as a new revision; the history only grows. */
  async rollback(id: number, revision: number): Promise<SaveResult> {
    const stored = await this.repo.config(id, revision);
    if (!stored) throw new UserError(`Revision ${revision} does not exist`);
    return this.store(id, stored.config, 'rollback', {
      note: `Rollback to revision ${revision}`,
      confirmImpact: true,
    });
  }

  /**
   * Queues an agent to write the configuration: from `brief` and the sources, or (`refine`) as a
   * change to the current draft, with `brief` as the instruction. Returns the draft's id, or the
   * id of the one already under way; `detail().drafts[0]` tells how it goes.
   */
  async draftWithAgent(
    id: number,
    input: { brief: string; provider: string; model: string; refine?: boolean },
  ): Promise<number> {
    this.deps.llms.get(input.provider);
    if (!input.model.trim()) throw new UserError('Choose a model');
    const [showcase, [latest]] = await Promise.all([this.repo.get(id), this.repo.drafts(id, 1)]);
    if (!showcase) throw new UserError('This showcase does not exist');
    if (latest && (latest.status === 'queued' || latest.status === 'running')) return latest.id;
    if (input.refine && !input.brief.trim()) throw new UserError('Say what to change');
    const draftId = await this.repo.createDraft({
      showcaseId: id,
      brief: input.brief,
      baseRevision: input.refine ? showcase.previewRevision : null,
      provider: input.provider,
      model: input.model,
    });
    this.deps.publisher.wake();
    return draftId;
  }

  /**
   * A link that shows the draft site for 24 hours. Pushes the draft first and waits for it, so
   * the link shows what the editor shows. The link is handed to a browser, so it has to lead to
   * the showcase's own public address, as the public app reported it with the push: anything else
   * is refused with a `UserError`.
   */
  async previewLink(id: number): Promise<PreviewLinkResponse> {
    const showcase = await this.repo.get(id);
    if (!showcase) throw new UserError('This showcase does not exist');
    let link: PreviewLinkResponse;
    let pushed: Showcase | null;
    try {
      await this.deps.publisher.syncNow(id);
      // The push may just have told the address for the first time.
      [link, pushed] = await Promise.all([
        this.deps.client.previewLink(showcase.tenantId),
        this.repo.get(id),
      ]);
    } catch (error) {
      throw explained(error);
    }
    if (!pushed?.siteUrl || !leadsTo(link.url, pushed.siteUrl))
      throw new UserError('The showcase answered with a preview link that is not on its own site');
    return link;
  }

  /**
   * Opens a draft showcase to readers with its draft configuration. Nothing is published by this:
   * the entries already on the draft site stay, and older posts come only through a backfill.
   */
  async goLive(id: number): Promise<void> {
    const [showcase, configs] = await Promise.all([this.repo.get(id), this.repo.configs(id)]);
    if (!showcase || !configs.preview) throw new UserError('This showcase does not exist');
    if (showcase.status !== 'draft') throw new UserError('Only a draft showcase can go live');
    const parsed = parseShowcaseConfig(configs.preview.config);
    if (!parsed.ok)
      throw new UserError(`The configuration has problems: ${parsed.issues[0]?.message ?? ''}`);
    const moved = await this.repo.goLive(
      id,
      configs.preview.revision,
      this.publishing(parsed.config),
    );
    if (!moved) throw new UserError('The showcase changed meanwhile; look again');
    logEvent('info', 'showcase.live', { showcaseId: id });
    this.deps.publisher.wake();
  }

  /** Takes the site down for readers and keeps everything else; `resume` reopens it. */
  async pause(id: number): Promise<void> {
    if (!(await this.repo.suspend(id, 'paused')))
      throw new UserError('Only a draft or live showcase can be paused');
    this.deps.publisher.wake();
  }

  /** Reopens a paused showcase as what it was before. */
  async resume(id: number): Promise<void> {
    if (!(await this.repo.resume(id))) throw new UserError('This showcase is not paused');
    this.deps.publisher.wake();
  }

  /** Takes the site down for good; its ledger stays for the record. */
  async archive(id: number): Promise<void> {
    if (!(await this.repo.suspend(id, 'archived')))
      throw new UserError('This showcase is archived already');
    this.deps.publisher.wake();
  }

  /**
   * Deletes an archived showcase: from the public app first (everything it holds of it), then
   * here, which frees the subdomain. The public app is always asked, whatever is recorded of
   * earlier pushes: the record can be behind it, and it notes the deletion of a showcase it never
   * saw, so a late push cannot bring one back. While it has not confirmed, the showcase and its
   * ledger stay here. Only a showcase nothing was ever sent of goes without it, when no public
   * app is set up at all.
   */
  async remove(id: number): Promise<void> {
    const showcase = await this.repo.get(id);
    if (!showcase) return;
    if (showcase.status !== 'archived') throw new UserError('Archive the showcase first');
    const { client } = this.deps;
    const unsent = showcase.pushedRevision === null && showcase.siteUrl === null;
    if (!unsent || (await client.isConfigured())) {
      try {
        await client.deleteTenant(showcase.tenantId, showcase.configGeneration + 1).catch(
          // The public app is ahead (a restored database on this side): delete above it.
          (error: unknown) => {
            const ahead = error instanceof ShowcaseApiError && error.code === 'stale_revision';
            if (!ahead || error.currentRevision === undefined) throw error;
            return client.deleteTenant(showcase.tenantId, error.currentRevision + 1);
          },
        );
      } catch (error) {
        const unknown = error instanceof ShowcaseApiError && error.code === 'not_found';
        if (!unknown) throw explained(error);
      }
    }
    await this.repo.delete(id);
  }

  /** A page of a showcase's entries; `status` narrows it (`review`: the Needs review queue). */
  items(showcaseId: number, filter: ItemFilter = {}): Promise<ShowcaseItem[]> {
    return this.repo.items(showcaseId, filter);
  }

  /** One entry with its derived and published versions, for the overrides editor. */
  async item(showcaseId: number, itemKey: string): Promise<ItemDetail | null> {
    const [item, content] = await Promise.all([
      this.repo.item(showcaseId, itemKey),
      this.repo.itemContent(showcaseId, itemKey),
    ]);
    if (!item || !content) return null;
    return {
      item,
      derived: content.derived?.item ?? null,
      published: content.published,
      extraction: content.derived?.extraction ?? null,
    };
  }

  /**
   * The Publish button of a post: publishes it on the showcase whatever the rules and the fit
   * check say. Returns the entry's key. A post without a finished analysis has nothing to publish
   * and is refused with a `UserError`.
   */
  async publish(showcaseId: number, postId: number): Promise<string> {
    const outcome = await this.repo.publish(showcaseId, postId);
    if ('refused' in outcome)
      throw new UserError(
        outcome.refused === 'unanalyzed'
          ? 'This post has no finished analysis yet; publish it once it is analyzed'
          : 'This post or showcase does not exist',
      );
    this.deps.publisher.wake();
    return outcome.itemKey;
  }

  /** Withdraws an entry and keeps it from being published again by itself. */
  unpublish(showcaseId: number, itemKey: string): Promise<void> {
    return this.change(showcaseId, itemKey, { kind: 'unpublish' });
  }

  /** Needs review → Publish anyway: publishes an entry the fit check or a failed extraction held. */
  publishAnyway(showcaseId: number, itemKey: string): Promise<void> {
    return this.change(showcaseId, itemKey, { kind: 'publishAnyway' });
  }

  /**
   * Needs review → Dismiss: an entry that is not public stays out for good; a public one keeps its
   * published version and drops the waiting update.
   */
  dismiss(showcaseId: number, itemKey: string): Promise<void> {
    return this.change(showcaseId, itemKey, { kind: 'dismiss' });
  }

  /**
   * Freezes an entry at its published version (a new analysis only marks an update as waiting),
   * or thaws it, which publishes a waiting update.
   */
  freeze(showcaseId: number, itemKey: string, frozen: boolean): Promise<void> {
    return this.change(showcaseId, itemKey, { kind: 'freeze', frozen });
  }

  /** Update available → Accept: publishes the post's newest analysis; a frozen entry stays frozen. */
  acceptUpdate(showcaseId: number, itemKey: string): Promise<void> {
    return this.change(showcaseId, itemKey, { kind: 'acceptUpdate' });
  }

  /**
   * Sets what is fixed by hand on an entry (title, dek, slug, track, tags, featured, cover,
   * archetype fields); these survive every new analysis. Replaces the earlier ones: pass `{}` to
   * clear them. Throws a `UserError` when the entry would no longer be valid with them.
   */
  async setOverrides(showcaseId: number, itemKey: string, overrides: unknown): Promise<void> {
    const parsed = itemOverrides.safeParse(overrides);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new UserError(
        `${issue?.path.join('.') || 'overrides'}: ${issue?.message ?? 'invalid'}`,
      );
    }
    const content = await this.repo.itemContent(showcaseId, itemKey);
    if (!content) throw new UserError('This entry does not exist');
    const base = content.derived?.item ?? content.published;
    if (base) {
      const checked = showcaseItemV1.safeParse({
        ...applyOverrides(base, parsed.data),
        key: itemKey,
        revision: 1,
      });
      if (!checked.success) {
        const [issue] = checked.error.issues;
        throw new UserError(`${issue?.path.join('.') || 'entry'}: ${issue?.message ?? 'invalid'}`);
      }
    }
    await this.change(showcaseId, itemKey, { kind: 'overrides', overrides: parsed.data });
  }

  /**
   * Prepares an uploaded picture (a logo, a cover) for publication and returns the reference to
   * put into a configuration or an entry's overrides. Throws when it is no usable image.
   */
  async addImage(data: Uint8Array): Promise<AssetRef> {
    const asset = await this.deps.images.add(data);
    if (!asset) throw new UserError('This file is not an image that can be published (SVG is not)');
    return asset;
  }

  /**
   * Publish existing → dry run: how many analyzed posts of the sources would be added, newest
   * first, and how many model calls that costs. Nothing is written.
   */
  async backfillPreview(
    id: number,
    filter: Partial<BackfillFilter> = {},
  ): Promise<BackfillPreview> {
    const { config, postIds } = await this.backfillPosts(id, filter);
    return {
      count: postIds.length,
      estimatedCompletions:
        config.pipeline.extraction.mode === 'structured_llm' ? postIds.length : 0,
    };
  }

  /**
   * Publish existing → run: adds those posts to the ledger in one statement, behind everything
   * else in the queue. Each is still judged by the rules when its turn comes. Returns how many.
   */
  async backfill(id: number, filter: Partial<BackfillFilter> = {}): Promise<number> {
    const { postIds } = await this.backfillPosts(id, filter);
    const added = await this.repo.addItems(id, postIds, 'auto', PRIORITY.backfill);
    logEvent('info', 'showcase.backfill', { showcaseId: id, added });
    if (added > 0) this.deps.publisher.wake();
    return added;
  }

  /** Jobs → Publishing → Retry failed: of one showcase or all; returns how many were queued. */
  async retryFailed(showcaseId: number | null = null): Promise<number> {
    const queued = await this.repo.retryFailed(showcaseId);
    if (queued > 0) this.deps.publisher.wake();
    return queued;
  }

  /** Verify: reads everything the public app holds of the showcase and compares it with the ledger. */
  async verify(id: number): Promise<VerifyReport> {
    const [showcase, ledger] = await Promise.all([this.repo.get(id), this.repo.ledger(id)]);
    if (!showcase) throw new UserError('This showcase does not exist');
    const remote = new Map<string, TenantStateResponse['items'][number]>();
    let tenant: VerifyReport['tenant'] = null;
    try {
      let cursor: string | null = null;
      do {
        const page: TenantStateResponse = await this.deps.client.state(showcase.tenantId, cursor);
        tenant = page.tenant;
        for (const item of page.items) remote.set(item.key, item);
        cursor = page.nextCursor;
      } while (cursor !== null);
    } catch (error) {
      const unknown = error instanceof ShowcaseApiError && error.code === 'not_found';
      if (!unknown) throw explained(error);
    }
    const report: VerifyReport = {
      tenant,
      tenantMatches:
        tenant !== null && tenant.slug === showcase.slug && tenant.status === showcase.status,
      missing: [],
      unexpected: [],
      differing: [],
      matching: 0,
      pending: 0,
    };
    const known = new Set<string>();
    for (const row of ledger) {
      known.add(row.itemKey);
      const held = remote.get(row.itemKey);
      const served = held !== undefined && !held.deleted;
      if (row.dirty && row.status !== 'failed') report.pending++;
      else if (row.remoteRevision === null) {
        if (served) report.unexpected.push(row.itemKey);
        else report.matching++;
      } else if (!served) report.missing.push(row.itemKey);
      else if (held.revision !== row.remoteRevision || held.payloadHash !== row.publishedHash)
        report.differing.push(row.itemKey);
      else report.matching++;
    }
    for (const [key, held] of remote)
      if (!known.has(key) && !held.deleted) report.unexpected.push(key);
    return report;
  }

  /**
   * Republish all: sends the showcase, its configurations and every entry that should be public
   * again, as after a lost public database. Returns how many entries were queued.
   */
  async republishAll(id: number): Promise<number> {
    const queued = await this.repo.republishAll(id);
    logEvent('info', 'showcase.republish', { showcaseId: id, queued });
    this.deps.publisher.wake();
    return queued;
  }

  /** Withdraws entries Verify found in the public app that the ledger does not know. */
  async withdrawUnknown(id: number, keys: string[]): Promise<number> {
    const valid = keys.filter((key) => ITEM_KEY_PATTERN.test(key));
    const added = await this.repo.adoptRemote(id, valid);
    if (added > 0) this.deps.publisher.wake();
    return added;
  }

  /**
   * Publish badges for a page of posts, in one query: per post, every showcase it can be published
   * on with the state of its entry there. Posts of channels no showcase takes are absent.
   */
  async badges(postIds: number[]): Promise<Map<number, PublishBadge[]>> {
    return Map.groupBy(await this.repo.badges(postIds), (badge) => badge.postId);
  }

  /** Jobs → Publishing: entries queued, running, held back for a retry, failed or up for review. */
  jobs(limit?: number): Promise<PublishingJob[]> {
    return this.repo.jobs(limit);
  }

  /** What deleting a channel would withdraw: live entries, and on how many showcases. */
  channelImpact(channelId: number): Promise<{ items: number; showcases: number }> {
    return this.repo.liveItemsOfChannel(channelId);
  }

  /** Topic pickers of the showcase page: every topic of its source channels, by channel and title. */
  sourceTopics(id: number): Promise<SourceTopic[]> {
    return this.repo.sourceTopics(id);
  }

  private async change(
    showcaseId: number,
    itemKey: string,
    change: Parameters<ShowcaseRepo['change']>[2],
  ): Promise<void> {
    if (!(await this.repo.change(showcaseId, itemKey, change)))
      throw new UserError('This entry does not exist');
    this.deps.publisher.wake();
  }

  /** The config entries are derived under: what readers see, else the draft. */
  private async active(id: number): Promise<ShowcaseConfigV1 | null> {
    const stored = await this.repo.config(id);
    const parsed = stored ? parseShowcaseConfig(stored.config) : null;
    return parsed?.ok ? parsed.config : null;
  }

  /** What a config says about publishing by itself, as the showcase row keeps it. */
  private publishing(config: ShowcaseConfigV1) {
    const { mode, autoSince } = config.pipeline.publish;
    return { autoPublish: mode === 'auto', autoSince: autoSince ? new Date(autoSince) : null };
  }

  private async store(
    id: number,
    input: unknown,
    origin: ConfigOrigin,
    options: SaveOptions,
  ): Promise<SaveResult> {
    const parsed = parseShowcaseConfig(input);
    if (!parsed.ok) return { saved: false, issues: parsed.issues };
    const [showcase, active] = await Promise.all([this.repo.get(id), this.active(id)]);
    if (!showcase) throw new UserError('This showcase does not exist');
    if (showcase.status === 'archived') throw new UserError('This showcase is archived');
    let { config } = parsed;
    // Publishing by itself starts with what is published from now on, never with the backlog.
    if (config.pipeline.publish.mode === 'auto' && !config.pipeline.publish.autoSince)
      config = {
        ...config,
        pipeline: {
          ...config.pipeline,
          publish: {
            ...config.pipeline.publish,
            autoSince: new Date(this.now()).toISOString(),
          },
        },
      };
    const goesLive = showcase.liveRevision !== null && options.publish !== false;
    // Entries follow the config readers see; a draft showcase's follow its draft.
    const applies = goesLive || showcase.liveRevision === null;
    const rulesChanged =
      applies && !same(active?.pipeline.publish.rules ?? {}, config.pipeline.publish.rules);
    const derivationChanged =
      applies &&
      (!active ||
        !same(active.pipeline, config.pipeline) ||
        !same(
          [active.site.item, active.site.archetype, active.site.locale, active.site.tracks],
          [config.site.item, config.site.archetype, config.site.locale, config.site.tracks],
        ));
    if (rulesChanged && !options.confirmImpact) {
      const impact = await this.impactOf(id, active?.pipeline.publish.rules ?? {}, config);
      if (impact.add > 0 || impact.remove > 0) return { saved: false, impact };
    }
    const revision = await this.repo.addRevision(id, {
      config,
      schemaVersion: SHOWCASE_CONFIG_VERSION,
      origin,
      note: options.note?.trim() || null,
      publish: goesLive ? this.publishing(config) : null,
      bumpItems: derivationChanged,
    });
    if (revision === null) throw new UserError('This showcase does not exist');
    logEvent('info', 'showcase.config_saved', { showcaseId: id, revision, origin });
    this.deps.publisher.wake();
    return { saved: true, revision };
  }

  private async impactOf(
    id: number,
    before: PublishRules,
    config: ShowcaseConfigV1,
  ): Promise<ConfigImpact> {
    const after = config.pipeline.publish.rules;
    const rows = await this.repo.itemFacts(id, excludedPhrases(before, after));
    let add = 0;
    let remove = 0;
    for (const row of rows) {
      const passes = ruleMismatch(after, row) === null;
      if (row.live && !passes) remove++;
      // Only what the old rules kept out comes in: a dismissed or reviewed entry stays put.
      if (!row.live && passes && row.status === 'skipped' && ruleMismatch(before, row) !== null)
        add++;
    }
    return { add, remove, rederive: rows.length };
  }

  /** The posts a backfill takes: candidates of the sources that pass the active rules. */
  private async backfillPosts(
    id: number,
    filter: Partial<BackfillFilter>,
  ): Promise<{ config: ShowcaseConfigV1; postIds: number[] }> {
    const config = await this.active(id);
    if (!config) throw new UserError('This showcase has no valid configuration');
    const { rules } = config.pipeline.publish;
    const limit = Math.min(Math.max(1, filter.limit ?? BACKFILL_DEFAULT), BACKFILL_MAX);
    const candidates = await this.repo.candidates(id, { ...filter, limit }, excludedPhrases(rules));
    return {
      config,
      postIds: candidates
        .filter((facts) => ruleMismatch(rules, facts) === null)
        .map((facts) => facts.postId),
    };
  }
}

/**
 * Whether `link` is a web page of the site at `siteUrl`: the same origin, and under the site's
 * path when the public app serves every showcase from one host (`/s/<slug>`).
 */
function leadsTo(link: string, siteUrl: string): boolean {
  let target: URL;
  let site: URL;
  try {
    target = new URL(link);
    site = new URL(siteUrl);
  } catch {
    return false;
  }
  // Only these have an origin to compare: a `javascript:` or `data:` address has none.
  if (!['https:', 'http:'].includes(site.protocol)) return false;
  const base = site.pathname.replace(/\/+$/u, '');
  return (
    target.origin === site.origin &&
    (target.pathname === base || target.pathname.startsWith(`${base}/`))
  );
}

/** A stored config that still reads as one; null otherwise. */
function readConfig(stored: { revision: number; config: unknown } | null) {
  const parsed = stored ? parseShowcaseConfig(stored.config) : null;
  return stored && parsed?.ok ? { revision: stored.revision, config: parsed.config } : null;
}

/** Sources as they can be stored: at least one, each channel as a whole or by topics. */
function checkedSources(sources: SourceRef[]): SourceRef[] {
  if (sources.length === 0) throw new UserError('Choose at least one channel or topic');
  const unique = new Map(
    sources.map((source) => [`${source.channelId}:${source.topicId ?? ''}`, source]),
  );
  const whole = new Set(
    [...unique.values()].filter((s) => s.topicId === null).map((s) => s.channelId),
  );
  if ([...unique.values()].some((s) => s.topicId !== null && whole.has(s.channelId)))
    throw new UserError('Choose a channel as a whole or by topics, not both');
  return [...unique.values()];
}
