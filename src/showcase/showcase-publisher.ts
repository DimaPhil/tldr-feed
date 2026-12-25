import {
  type AssetRef,
  type ConfigChannel,
  type PlatformResponse,
  type ShowcaseConfigV1,
  contractSupported,
  entryPath,
  itemAssets,
  showcaseConfigV1,
  showcaseItemV1,
} from '@tldr-feed/showcase-contract';
import { canonicalJson, payloadHashOf, sha256Of } from '@tldr-feed/showcase-contract/node';
import type { PostsRepo } from '../db/posts-repo.js';
import type { ShowcaseRepo } from '../db/showcase-repo.js';
import { type Post, RETRY_DELAYS_MS } from '../domain/models.js';
import type {
  AssetMap,
  DerivedItem,
  ExtractionVerdict,
  ItemClaim,
  ItemContent,
  ItemStatus,
  PostContext,
  TenantPush,
  TenantPushed,
  TenantSync,
} from '../domain/showcase.js';
import { type Clock, systemClock } from '../lib/clock.js';
import { TransientError, UserError, errorMessage, isTransient } from '../lib/errors.js';
import { HttpError } from '../lib/http.js';
import { errorFields, logEvent, withLogContext } from '../lib/log.js';
import type { LlmRegistry } from '../llm/llm-registry.js';
import type { SettingsReader } from '../settings/settings-store.js';
import type { ShowcaseDrafter } from './config-drafter.js';
import {
  evidenceBundle,
  extractionInstructions,
  needsTranscript,
  parseVerdict,
} from './extraction.js';
import { applyOverrides, buildItem, inputHashOf, sourceHashOf } from './item-payload.js';
import { excludedPhrases, ruleFactsOf, ruleMismatch } from './rules.js';
import {
  ShowcaseApiError,
  type ShowcaseClient,
  ShowcaseUnreachableError,
} from './showcase-client.js';
import type { ShowcaseImages } from './showcase-images.js';

/** Longer than an agent may take to answer; renewed while an item is worked on. */
const LEASE_MS = 10 * 60_000;
const DRAFT_LEASE_MS = 10 * 60_000;
const ERROR_RETRY_MS = 60_000;
/** Timers do not run while a machine sleeps: look at the clock at least this often. */
const MAX_TIMER_MS = 10 * 60_000;
/** Margin past a due time, so the look that follows finds it due. */
const MARGIN_MS = 1000;
const STOP_WAIT_MS = 5000;
/**
 * A page that was taken down is asked for this many times, this far apart, before the withdrawal
 * counts as not done and waits for a retry: a cache that is being emptied needs a moment.
 */
const VERIFY_TRIES = 3;
const VERIFY_WAIT_MS = 1000;

/**
 * Why nothing is sent: `off` (paused in the settings), `unconfigured` (no URL or key),
 * `unreachable`, `unauthorized` (the key is refused), `contract` (the public app speaks another
 * version) or `quota` (the extraction model's subscription is used up).
 */
export type PauseReason =
  | 'off'
  | 'unconfigured'
  | 'unreachable'
  | 'unauthorized'
  | 'contract'
  | 'quota';

/** In-memory counters since the start (no database behind them). */
export interface PublisherStats {
  /** Items being worked on right now. */
  active: number;
  published: number;
  withdrawn: number;
  /** Held back: for review, or because they do not qualify. */
  held: number;
  retried: number;
  failed: number;
  /** Showcases whose status or config was pushed. */
  synced: number;
  /** Configurations written by an agent. */
  drafted: number;
  /** Null while publishing; otherwise why it waits and (epoch ms, null: for a change) until when. */
  paused: { reason: PauseReason; message: string; until: number | null } | null;
}

export interface PublisherOptions {
  /** Items pushed at the same time. */
  concurrency?: number;
  /** Fallback look at the database while idle; long enough for Neon to scale to zero. */
  idleMs?: number;
  leaseMs?: number;
  clock?: Clock;
}

export interface PublisherDeps {
  repo: Pick<
    ShowcaseRepo,
    | 'unsynced'
    | 'savePushes'
    | 'claimNext'
    | 'msUntilNext'
    | 'renew'
    | 'saveDerived'
    | 'completePublish'
    | 'settle'
    | 'forget'
    | 'release'
    | 'retryLater'
    | 'fail'
    | 'bumpGeneration'
    | 'postContext'
    | 'claimDraft'
  >;
  posts: Pick<PostsRepo, 'get'>;
  client: Pick<
    ShowcaseClient,
    | 'isConfigured'
    | 'platform'
    | 'putTenant'
    | 'putConfig'
    | 'assetsMissing'
    | 'uploadAsset'
    | 'putAsset'
    | 'putItem'
    | 'deleteItem'
    | 'publicStatus'
  >;
  images: Pick<ShowcaseImages, 'frame' | 'cover' | 'read'>;
  llms: Pick<LlmRegistry, 'get'>;
  settings: Pick<SettingsReader, 'get'>;
  drafter: Pick<ShowcaseDrafter, 'run'>;
}

/** A reason for the publisher itself to wait, found before anything was sent. */
class PauseError extends Error {
  constructor(
    readonly reason: PauseReason,
    message: string,
  ) {
    super(message);
    this.name = 'PauseError';
  }
}

/** Media Ingest answers so when the agent's subscription has no quota left. */
const isQuotaError = (error: unknown) =>
  error instanceof HttpError && error.message.includes('subscription_quota_exhausted');

const isGone = (status: number) => status === 404 || status === 410;

/** The public app will not give the showcase this subdomain: it is reserved, or another has it. */
const isSlugRefusal = (error: unknown): error is ShowcaseApiError =>
  error instanceof ShowcaseApiError &&
  (error.code === 'slug_taken' || error.code === 'slug_reserved');

/** What the publisher does with one item, by what its error says. */
function pauseReasonOf(error: unknown): PauseReason | null {
  if (error instanceof PauseError) return error.reason;
  if (error instanceof ShowcaseUnreachableError) return 'unreachable';
  if (error instanceof ShowcaseApiError) {
    if ([401, 403].includes(error.status) || ['unauthorized', 'redirect'].includes(error.code))
      return 'unauthorized';
    return error.code === 'unsupported_contract' ? 'contract' : null;
  }
  return isQuotaError(error) ? 'quota' : null;
}

/**
 * Brings the public app up to date with the ledger: every showcase whose status or configuration
 * changed, then every item whose desired state differs from what the public app holds, most urgent
 * first. It only ever sends; nothing reaches this app from outside.
 *
 * Work is found in the database, so a crash loses nothing. Between work it sleeps without touching
 * the database (Neon can suspend): it looks again when told (`wake`), when a held-back retry or
 * the lease of a dead run is due, and otherwise every `idleMs`. When the public app cannot be
 * reached, refuses the key or speaks another contract version, or when the extraction model's
 * subscription is used up, it stops sending as a whole instead of failing item after item. Agent
 * drafts of configurations are written all the same: they need no public app.
 */
export class ShowcasePublisher {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private current: Promise<void> | null = null;
  /** Something changed during the current round: look again before sleeping. */
  private again = false;
  private abort = new AbortController();
  private pause: { reason: PauseReason; message: string; until: number } | null = null;
  /** Consecutive pauses for an unreachable public app: each waits longer. */
  private outages = 0;
  private platform: { at: number; value: PlatformResponse } | null = null;
  /** Showcases whose push failed: when each is tried again, and at which generation it failed. */
  private readonly tenantRetry = new Map<
    number,
    { at: number; failures: number; generation: number }
  >();
  private drafting: Promise<void> | null = null;
  private draftId: number | null = null;
  /** One model call at a time, so a backfill never crowds the agents that analyze posts. */
  private extractionSlot: Promise<unknown> = Promise.resolve();
  private active = 0;
  private readonly counts = {
    published: 0,
    withdrawn: 0,
    held: 0,
    retried: 0,
    failed: 0,
    synced: 0,
    drafted: 0,
  };
  private readonly concurrency: number;
  private readonly idleMs: number;
  private readonly leaseMs: number;
  private readonly clock: Clock;

  constructor(
    private readonly deps: PublisherDeps,
    options: PublisherOptions = {},
  ) {
    this.concurrency = options.concurrency ?? 2;
    this.idleMs = options.idleMs ?? 30 * 60_000;
    this.leaseMs = options.leaseMs ?? LEASE_MS;
    this.clock = options.clock ?? systemClock;
  }

  /** In-memory counters (zero DB queries; safe for frequent `/healthz` probes). */
  stats(): PublisherStats {
    const { pause } = this;
    return {
      active: this.active,
      ...this.counts,
      paused: pause && {
        reason: pause.reason,
        message: pause.message,
        until: Number.isFinite(pause.until) ? pause.until : null,
      },
    };
  }

  start(): void {
    this.running = true;
    this.abort = new AbortController();
    this.wake();
  }

  /** Stops taking work; an item under way keeps its lease and is taken again once it expires. */
  async stop(): Promise<void> {
    this.running = false;
    this.clearTimer();
    this.abort.abort();
    await Promise.race([
      Promise.all([this.current, this.drafting]),
      new Promise<void>((resolve) => this.clock.setTimeout(resolve, STOP_WAIT_MS)),
    ]);
  }

  /**
   * There may be work: a hint only, since the rows are stored. Every change to the ledger made by
   * this process ends with it, so nothing waits for the idle look.
   */
  wake(): void {
    if (!this.running) return;
    if (this.current) {
      this.again = true;
      return;
    }
    this.clearTimer();
    this.current = this.round().then((wait) => {
      this.current = null;
      if (this.again) {
        this.again = false;
        this.wake();
      } else if (this.running) this.sleepUntil(this.clock.now() + wait);
    });
  }

  /** Ends a pause (the settings changed, or someone asked to try again) and looks for work. */
  resume(): void {
    this.pause = null;
    this.platform = null;
    this.outages = 0;
    this.tenantRetry.clear();
    this.wake();
  }

  /**
   * Pushes one showcase's status and configuration now, for an operator who waits for it (a
   * preview link needs the draft in place). Throws what kept it from going through.
   */
  async syncNow(showcaseId: number): Promise<void> {
    const standing = await this.standing();
    if (standing) throw new UserError(standing.message);
    const row = (await this.deps.repo.unsynced()).find((item) => item.id === showcaseId);
    if (!row) return;
    const { push, failure } = await this.pushTenant(row);
    await this.deps.repo.savePushes([push]);
    if (push.raiseAbove !== null) this.wake();
    if (failure) throw failure;
    if (push.syncError) throw new UserError(push.syncError);
  }

  private sleepUntil(at: number): void {
    const left = at - this.clock.now();
    if (!Number.isFinite(left)) return;
    this.timer = this.clock.setTimeout(
      () => (this.clock.now() >= at ? this.wake() : this.sleepUntil(at)),
      Math.min(Math.max(0, left), MAX_TIMER_MS),
    );
  }

  private clearTimer(): void {
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  /** Does everything that is due; returns how long nothing else will be. Never rejects. */
  private async round(): Promise<number> {
    try {
      // An agent needs no public app: drafts are written through every pause.
      this.writeDrafts();
      if (this.pause && this.clock.now() < this.pause.until) return await this.whilePaused();
      // Settings are cached in memory: this reads the database only after one changed.
      const standing = await this.standing();
      if (standing) {
        this.pause = { ...standing, until: Infinity };
        return await this.whilePaused();
      }
      if (this.pause) {
        // Back from a pause: ask the public app before anything is sent.
        this.platform = null;
        try {
          await this.ensurePlatform();
        } catch (error) {
          if (!this.pauseFor(error)) throw error;
          return await this.whilePaused();
        }
        logEvent('info', 'showcase.resumed', { reason: this.pause.reason });
        this.pause = null;
        this.outages = 0;
      }
      const tenants = await this.syncTenants();
      await Promise.all(Array.from({ length: this.concurrency }, () => this.drain()));
      if (this.pause) return await this.whilePaused();
      const next = await this.deps.repo.msUntilNext(this.leaseMs, DRAFT_LEASE_MS, this.draftId);
      return Math.min(
        this.idleMs,
        tenants,
        next === null ? Infinity : Math.max(0, next) + MARGIN_MS,
      );
    } catch (error) {
      logEvent('error', 'showcase.round_failed', errorFields(error));
      return ERROR_RETRY_MS;
    }
  }

  private untilResume(): number {
    return this.pause ? this.pause.until - this.clock.now() : 0;
  }

  /**
   * How long a round that found the publisher paused sleeps: until the pause ends, or until a
   * draft is due before that (one held back for a retry, or left by a run that died). Without
   * either, only a change wakes it.
   */
  private async whilePaused(): Promise<number> {
    const draft = await this.deps.repo.msUntilNext(
      this.leaseMs,
      DRAFT_LEASE_MS,
      this.draftId,
      true,
    );
    return Math.min(this.untilResume(), draft === null ? Infinity : Math.max(0, draft) + MARGIN_MS);
  }

  /** A reason to stay idle that only a settings change ends. */
  private async standing(): Promise<{ reason: PauseReason; message: string } | null> {
    if ((await this.deps.settings.get('showcase_publishing')) === 'paused')
      return { reason: 'off', message: 'Publishing is paused (Admin → Integrations → Showcase)' };
    if (!(await this.deps.client.isConfigured()))
      return { reason: 'unconfigured', message: 'No showcase URL and ingest key are set' };
    return null;
  }

  /**
   * What the public app accepts, asked at most every `idleMs`. Throws when it and this build have
   * no contract version in common, or when the settings cannot work.
   */
  private async ensurePlatform(): Promise<PlatformResponse> {
    const known = this.platform;
    if (known && this.clock.now() - known.at < this.idleMs) return known.value;
    let value: PlatformResponse;
    try {
      value = await this.deps.client.platform();
    } catch (error) {
      if (error instanceof UserError) throw new PauseError('unconfigured', error.message);
      throw error;
    }
    if (!contractSupported(value.contract))
      throw new PauseError(
        'contract',
        `The showcase accepts contract versions ${value.contract.min}–${value.contract.max}; this app speaks another. Deploy the showcase first, then this app.`,
      );
    this.platform = { at: this.clock.now(), value };
    return value;
  }

  /** Stops the publisher as a whole when `error` says so; false when it is an item's own. */
  private pauseFor(error: unknown): boolean {
    const reason = pauseReasonOf(error);
    if (!reason) return false;
    // Items under way when the pause began fail the same way: one pause, not a longer one each.
    // A pause that is over is not that: the look that ended it failed again, and waits anew.
    if (this.pause?.reason === reason && this.pause.until > this.clock.now()) return true;
    const wait =
      reason === 'unreachable'
        ? RETRY_DELAYS_MS[Math.min(this.outages++, RETRY_DELAYS_MS.length - 1)]!
        : reason === 'unconfigured'
          ? Infinity
          : this.idleMs;
    this.pause = { reason, message: errorMessage(error), until: this.clock.now() + wait };
    logEvent('warn', 'showcase.paused', { reason, delayMs: Number.isFinite(wait) ? wait : null });
    return true;
  }

  /** Writes queued drafts beside the round: an agent may take minutes, publishing goes on. */
  private writeDrafts(): void {
    if (this.drafting) return;
    this.drafting = (async () => {
      let unsaved = false;
      try {
        while (this.running) {
          const claim = await this.deps.repo.claimDraft(DRAFT_LEASE_MS);
          if (!claim) break;
          this.draftId = claim.id;
          const saved = await withLogContext({ draftId: claim.id }, () =>
            this.deps.drafter.run(claim, this.abort.signal),
          );
          this.draftId = null;
          if (saved) {
            this.counts.drafted++;
            // Its revision is to be pushed, and its sample entries published.
            this.wake();
          } else unsaved = true;
        }
      } catch (error) {
        logEvent('error', 'showcase.drafts_failed', errorFields(error));
      } finally {
        this.draftId = null;
        this.drafting = null;
        // One may be held back for a retry: the round that looked while it ran did not count it.
        if (unsaved) this.wake();
      }
    })();
  }

  /**
   * Pushes every showcase that changed; returns how long until one that failed is tried again.
   * Their outcomes are recorded together, in one statement.
   */
  private async syncTenants(): Promise<number> {
    const rows = await this.deps.repo.unsynced();
    const pushes: TenantPush[] = [];
    let wait = Infinity;
    for (const row of rows) {
      if (!this.running || this.pause) break;
      const failed = this.tenantRetry.get(row.id);
      const now = this.clock.now();
      if (failed && failed.generation === row.configGeneration && failed.at > now) {
        wait = Math.min(wait, failed.at - now);
        continue;
      }
      const { push, failure } = await this.pushTenant(row);
      pushes.push(push);
      if (push.raiseAbove !== null) this.again = true;
      if (!failure) {
        this.tenantRetry.delete(row.id);
        if (push.caughtUp) this.counts.synced++;
        logEvent(push.syncError ? 'warn' : 'info', 'showcase.synced', {
          showcaseId: row.id,
          refused: push.syncError !== null,
        });
        continue;
      }
      logEvent('warn', 'showcase.sync_failed', { showcaseId: row.id, ...errorFields(failure) });
      if (this.pauseFor(failure)) break;
      const failures = (failed?.failures ?? 0) + 1;
      const delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length) - 1]!;
      this.tenantRetry.set(row.id, {
        at: now + delay,
        failures,
        generation: row.configGeneration,
      });
      wait = Math.min(wait, delay);
    }
    await this.deps.repo.savePushes(pushes);
    return wait;
  }

  /**
   * Sends what the public app lacks of one showcase: its subdomain and status, and each config
   * whose public half changed. Never throws: what went through is in `push`, what stopped it in
   * `failure`.
   */
  private async pushTenant(row: TenantSync): Promise<{ push: TenantPush; failure: unknown }> {
    const revision = row.configGeneration;
    let pushed: TenantPushed | null =
      row.pushedRevision === null
        ? null
        : {
            revision: row.pushedRevision,
            slug: row.pushedSlug!,
            status: row.pushedStatus!,
            liveSite: row.pushedLiveSite,
            previewSite: row.pushedPreviewSite,
            siteUrl: null,
          };
    const push = (extra: Partial<TenantPush> = {}): TenantPush => ({
      id: row.id,
      generation: revision,
      pushed,
      caughtUp: false,
      syncError: null,
      raiseAbove: null,
      ...extra,
    });
    const { client } = this.deps;
    // Sent for every generation, whatever was recorded of earlier ones. The record can be behind
    // the public app (a push whose showcase changed under it is not recorded, and Republish all
    // forgets it), so "paused already" or "never heard of it" here may be an open site there. A
    // repeat is answered as the first time.
    const tenant = async () => {
      const { status } = row;
      const down = status === 'paused' || status === 'archived';
      let { slug } = row;
      let refused: ShowcaseApiError | null = null;
      let answer;
      try {
        answer = await client.putTenant(row.tenantId, { slug, status, revision });
      } catch (error) {
        // A subdomain the public app refuses must not keep a site open that is to be taken
        // down: it goes down under the subdomain it has, and the refusal is reported after.
        const held = pushed?.slug;
        if (!(down && isSlugRefusal(error) && held !== undefined && held !== slug)) throw error;
        refused = error;
        slug = held;
        answer = await client.putTenant(row.tenantId, { slug, status, revision });
      }
      // A site taken down must be gone for readers, at the address the public app gave.
      if (down && (await this.stillAnswers(answer.url)) !== null)
        throw new TransientError('The site still answers after it was taken down');
      pushed = {
        revision,
        slug,
        status,
        liveSite: pushed?.liveSite ?? null,
        previewSite: pushed?.previewSite ?? null,
        siteUrl: answer.url,
      };
      if (refused) throw refused;
    };
    const config = async (channel: ConfigChannel, stored: unknown) => {
      if (stored === null || stored === undefined || row.status === 'archived' || !pushed) return;
      const { site } = showcaseConfigV1.parse(stored);
      const digest = sha256Of(canonicalJson(site));
      const key = channel === 'live' ? 'liveSite' : 'previewSite';
      if (pushed[key] === digest) return;
      if (site.logo) await this.ensureAssets(row.tenantId, [site.logo], { showcaseId: row.id });
      await client.putConfig(row.tenantId, { revision, channel, site });
      pushed =
        channel === 'live'
          ? { ...pushed, revision, liveSite: digest }
          : { ...pushed, revision, previewSite: digest };
    };
    try {
      await this.ensurePlatform();
      // A site goes live with its config in place; any other change of status goes first.
      const configFirst = row.status === 'live' && pushed !== null;
      if (!configFirst) await tenant();
      await config('live', row.liveConfig);
      await config('preview', row.previewConfig);
      if (configFirst) await tenant();
      return { push: push({ caughtUp: true }), failure: null };
    } catch (error) {
      if (error instanceof ShowcaseApiError) {
        // The public app is ahead (a restored database on this side): continue above it.
        if (error.code === 'stale_revision' || error.code === 'digest_conflict')
          return { push: push({ raiseAbove: error.currentRevision ?? revision }), failure: null };
        // Refused for good (the subdomain is taken): wait for a change instead of retrying.
        if (!pauseReasonOf(error) && !isTransient(error))
          return { push: push({ caughtUp: true, syncError: error.message }), failure: null };
      } else if (!pauseReasonOf(error) && !isTransient(error)) {
        return { push: push({ caughtUp: true, syncError: errorMessage(error) }), failure: null };
      }
      return { push: push(), failure: error };
    }
  }

  /** Takes items until none is due, the publisher pauses or stops. */
  private async drain(): Promise<void> {
    while (this.running && !this.pause) {
      const claim = await this.deps.repo.claimNext(this.leaseMs);
      if (!claim) return;
      await withLogContext({ showcaseId: claim.showcaseId, itemKey: claim.itemKey }, () =>
        this.process(claim),
      );
    }
  }

  private async process(claim: ItemClaim): Promise<void> {
    const started = this.clock.now();
    const lost = new AbortController();
    const signal = AbortSignal.any([lost.signal, this.abort.signal]);
    this.active++;
    const heartbeat = this.clock.setInterval(
      () =>
        void this.deps.repo.renew(claim).then(
          // Fenced off (unpublished, paused, its channel deleted): this run's writes are void.
          (owned) => owned || lost.abort(),
          (error: unknown) => logEvent('warn', 'showcase.heartbeat_failed', errorFields(error)),
        ),
      this.leaseMs / 3,
    );
    try {
      const outcome = await this.run(claim, signal);
      logEvent('info', 'showcase.item', {
        outcome,
        attempts: claim.attempts,
        durationMs: this.clock.now() - started,
      });
    } catch (error) {
      await this.failed(claim, error, signal, started);
    } finally {
      this.clock.clearInterval(heartbeat);
      this.active--;
    }
  }

  /** What an item's failure means for it, by the error. */
  private async failed(
    claim: ItemClaim,
    error: unknown,
    signal: AbortSignal,
    started: number,
  ): Promise<void> {
    const fields = { attempts: claim.attempts, durationMs: this.clock.now() - started };
    if (signal.aborted) {
      logEvent('info', 'showcase.item_aborted', fields);
      return;
    }
    // The publisher's own problem: the item goes back as it was, its retries untouched.
    if (this.pauseFor(error)) return this.deps.repo.release(claim);
    const planned = isTransient(error) ? RETRY_DELAYS_MS[claim.attempts - 1] : undefined;
    if (planned === undefined) {
      await this.deps.repo.fail(claim, errorMessage(error));
      this.counts.failed++;
      logEvent('warn', 'showcase.item_failed', { ...fields, ...errorFields(error) });
      return;
    }
    const asked = error instanceof HttpError ? (error.retryAfterMs ?? 0) : 0;
    const delay = Math.max(planned, asked);
    await this.deps.repo.retryLater(claim, errorMessage(error), delay);
    this.counts.retried++;
    logEvent('warn', 'showcase.item_retry', { ...fields, delayMs: delay, ...errorFields(error) });
  }

  /**
   * Decides what one item should be and makes the public app agree. In order: an entry whose post
   * is gone or that is withheld is withdrawn; a post without a finished analysis is left as it is;
   * an entry published by hand goes out whatever the rules say; an automatic one must come from a
   * source, pass the rules and, when asked for, the model's fit check.
   */
  private async run(claim: ItemClaim, signal: AbortSignal): Promise<string> {
    if (claim.postId === null || claim.intent === 'withhold')
      return this.withdraw(claim, 'withdrawn', null);
    const config = showcaseConfigV1.parse(claim.config);
    const [post, context] = await Promise.all([
      this.deps.posts.get(claim.postId),
      this.deps.repo.postContext(claim.showcaseId, claim.postId, needsTranscript(config)),
    ]);
    // Deleted since the claim: the row lost its post and its claim with it.
    if (!post || !context) return 'gone';
    if (post.summary === null)
      return this.park(claim, 'skipped', 'The post has no finished analysis');
    const manual = claim.intent === 'publish';
    const { publish } = config.pipeline;
    if (!manual) {
      const facts = ruleFactsOf(post, context, excludedPhrases(publish.rules));
      const mismatch = ruleMismatch(publish.rules, facts);
      // Rules are the operator's own: what no longer passes them comes down.
      if (mismatch) return this.withdraw(claim, 'skipped', mismatch);
    }

    const sourceHash = sourceHashOf(post, context);
    const inputHash = inputHashOf(sourceHash, config);
    const live = claim.remoteRevision !== null;
    const stored = claim.derived;
    // The post was analyzed again and the showcase does not follow reanalyses by itself.
    const outdated =
      live &&
      publish.syncOnReanalysis !== 'auto' &&
      claim.derivedInputHash !== null &&
      Boolean(stored?.item) &&
      stored?.sourceHash !== sourceHash;
    let derived: DerivedItem;
    let assetMap: AssetMap = claim.assetMap ?? {};
    // Whether a newer version waits for a decision: null leaves what the row says.
    let waiting: boolean | null = false;
    // A frozen entry stands until an accepted update asked for a new one (`acceptUpdate` forgets
    // what it was derived from). What that run cannot replace stays as it was.
    const frozen = claim.frozen && claim.derivedInputHash !== null;
    const reused = Boolean(stored?.item && (frozen || outdated));
    if (stored && reused) {
      // The published version stands; only what was set by hand is applied to it.
      derived = stored;
      waiting = outdated && publish.syncOnReanalysis === 'review' ? true : null;
    } else {
      const extraction = await this.extract(claim, post, context, config, inputHash, signal);
      const judged = {
        item: stored?.item ?? null,
        sourceHash: stored?.sourceHash ?? null,
        extraction,
      };
      const exempt = manual || claim.manualException;
      if (extraction && 'error' in extraction && !exempt)
        return this.park(claim, 'review', `Extraction failed: ${extraction.error}`, {
          derived: judged,
          derivedInputHash: inputHash,
        });
      const verdict = extraction && !('error' in extraction) ? extraction : null;
      if (publish.requireFit && !exempt && verdict?.fit.match !== true) {
        const why = verdict?.fit.reason || 'the model gave no reason';
        const reason =
          verdict?.fit.match === false ? `Does not fit: ${why}` : `Fit is uncertain: ${why}`;
        return this.park(claim, 'review', reason, { derived: judged, derivedInputHash: inputHash });
      }
      const prepared = await this.prepareImages(post, context, assetMap);
      assetMap = prepared.assetMap;
      derived = {
        item: buildItem({ post, context, config, ...prepared, verdict }),
        sourceHash,
        extraction,
      };
    }

    const content = this.effective(derived.item!, claim, config);
    const payloadHash = payloadHashOf({ ...content, key: claim.itemKey });
    const kept = {
      derived,
      derivedInputHash: reused ? (claim.derivedInputHash ?? inputHash) : inputHash,
    };
    // The public app holds exactly this: nothing to send.
    if (live && claim.publishedHash === payloadHash) {
      await this.deps.repo.settle(claim, {
        status: 'published',
        skipReason: waiting ? 'The post was analyzed again' : null,
        ...(waiting === null ? {} : { updateAvailable: waiting }),
        derived: kept,
      });
      return 'unchanged';
    }
    // Stored before anything is sent: a retry sends the same, and a later run knows a copy may be out.
    if (!(await this.deps.repo.saveDerived(claim, { ...kept, assetMap, payloadHash })))
      return 'lost';
    signal.throwIfAborted();
    await this.ensurePlatform();
    const { tenantId } = claim.showcase;
    await this.ensureAssets(tenantId, itemAssets(content), {
      showcaseId: claim.showcaseId,
      itemKey: claim.itemKey,
    });
    signal.throwIfAborted();
    try {
      await this.deps.client.putItem(tenantId, {
        payloadHash,
        item: { ...content, key: claim.itemKey, revision: claim.generation },
      });
    } catch (error) {
      if (await this.outrun(claim, error)) return 'superseded';
      // Uploaded a moment ago and not seen yet: the next run sends them again.
      if (error instanceof ShowcaseApiError && error.code === 'missing_assets')
        throw new TransientError(error.message);
      throw error;
    }
    const recorded = await this.deps.repo.completePublish(claim, content, payloadHash, waiting);
    if (recorded) this.counts.published++;
    return recorded ? 'published' : 'lost';
  }

  /**
   * The public app holds this revision with other content, or a later one: the row moves above it
   * and is sent again as a new write. True when that was the error.
   */
  private async outrun(claim: ItemClaim, error: unknown): Promise<boolean> {
    if (
      !(error instanceof ShowcaseApiError) ||
      !['digest_conflict', 'stale_revision'].includes(error.code)
    )
      return false;
    await this.deps.repo.bumpGeneration(claim, error.currentRevision ?? claim.generation);
    this.again = true;
    return true;
  }

  /** The entry as it goes out: what was set by hand applied, checked against the contract. */
  private effective(item: ItemContent, claim: ItemClaim, config: ShowcaseConfigV1): ItemContent {
    const content = applyOverrides(item, claim.overrides);
    // A track removed from the configuration since: the default one takes its entries.
    if (!config.site.tracks.some((track) => track.id === content.trackId))
      content.trackId = config.pipeline.defaultTrackId;
    const checked = showcaseItemV1.safeParse({
      ...content,
      key: claim.itemKey,
      revision: claim.generation,
    });
    if (!checked.success) {
      const [issue] = checked.error.issues;
      throw new Error(
        `The entry cannot be published (${issue?.path.join('.') || 'entry'}: ${issue?.message ?? 'invalid'})`,
      );
    }
    const { key: _key, revision: _revision, ...valid } = checked.data;
    return valid;
  }

  /**
   * The extraction model's answer for this content: the stored one when the content is unchanged,
   * else one call. Null in direct mode. An answer that cannot be used is kept as `error`, so the
   * same content is not sent again; a failure that may pass is thrown.
   */
  private async extract(
    claim: ItemClaim,
    post: Post,
    context: PostContext,
    config: ShowcaseConfigV1,
    inputHash: string,
    signal: AbortSignal,
  ): Promise<ExtractionVerdict | { error: string } | null> {
    const { mode, provider, model } = config.pipeline.extraction;
    if (mode !== 'structured_llm') return null;
    if (claim.derived && claim.derivedInputHash === inputHash) return claim.derived.extraction;
    if (!provider || !model) return { error: 'No extraction model is chosen' };
    return this.exclusive(async () => {
      signal.throwIfAborted();
      // Paused while this one waited for the slot: it goes back instead of asking again.
      if (this.pause) throw new PauseError(this.pause.reason, this.pause.message);
      let text: string;
      try {
        text = await this.deps.llms.get(provider).complete({
          model,
          system: extractionInstructions(config),
          prompt: evidenceBundle(post, context),
          signal,
        });
      } catch (error) {
        // Set here, inside the slot, so the item waiting for it does not ask in vain.
        if (!signal.aborted && this.pauseFor(error)) throw error;
        if (signal.aborted || isTransient(error)) throw error;
        return { error: errorMessage(error) };
      }
      try {
        return parseVerdict(text, config);
      } catch (error) {
        return { error: errorMessage(error) };
      }
    });
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.extractionSlot.then(run, run);
    this.extractionSlot = next.catch(() => {});
    return next;
  }

  /**
   * The images an entry shows: the article's frames that pass the checks, and a cover from the
   * post's own pictures when the article shows none.
   */
  private async prepareImages(
    post: Post,
    context: PostContext,
    known: AssetMap,
  ): Promise<{ figures: Map<string, AssetRef>; cover: AssetRef | null; assetMap: AssetMap }> {
    const figures = new Map<string, AssetRef>();
    for (const frame of post.frames) {
      const asset = await this.deps.images.frame(frame);
      if (asset) figures.set(frame.frameId, asset);
    }
    const shown = post.article?.sections.some(
      (section) => section.figure && figures.has(section.figure.frameId),
    );
    if (shown) return { figures, cover: null, assetMap: {} };
    return { figures, ...(await this.deps.images.cover(post, context.channel, known)) };
  }

  /** Uploads the images the public app does not hold yet; `origin`: what shows them, for the log. */
  private async ensureAssets(
    tenantId: string,
    refs: AssetRef[],
    origin: { showcaseId: number; itemKey?: string },
  ): Promise<void> {
    if (refs.length === 0) return;
    const { client, images } = this.deps;
    const files = new Map<string, NonNullable<Awaited<ReturnType<ShowcaseImages['read']>>>>();
    for (const ref of refs) {
      const file = await images.read(ref);
      if (!file) throw new Error(`Image ${ref.sha256.slice(0, 12)} is not stored here`);
      files.set(ref.sha256, file);
    }
    const missing = await client.assetsMissing(
      tenantId,
      [...files.values()].map((file) => file.upload),
    );
    for (const target of missing) {
      const file = files.get(target.sha256);
      if (!file) continue;
      try {
        await client.uploadAsset(tenantId, target, file.data);
      } catch (error) {
        // Storage refused the direct upload: the ingest API takes the bytes itself.
        const refused = error instanceof ShowcaseApiError && !isTransient(error);
        if (target.via !== 'presigned' || !refused) throw error;
        logEvent('warn', 'showcase.upload_fallback', {
          ...origin,
          sha256: target.sha256,
          ...errorFields(error),
        });
        await client.putAsset(tenantId, target, file.data);
      }
    }
  }

  /**
   * Takes an entry down: deletes it at the claimed generation, checks that readers get a 404 or
   * 410 for its page, and only then records it. A row that never left this app needs no request;
   * one that may have (an earlier run sent it and never learned the answer) is deleted to be sure.
   */
  private async withdraw(
    claim: ItemClaim,
    status: Extract<ItemStatus, 'withdrawn' | 'skipped' | 'review'>,
    reason: string | null,
    derived?: { derived: DerivedItem; derivedInputHash: string },
  ): Promise<string> {
    const { showcase } = claim;
    if (claim.remoteRevision !== null || claim.payloadHash !== null) {
      await this.ensurePlatform();
      try {
        await this.deps.client.deleteItem(showcase.tenantId, claim.itemKey, claim.generation);
      } catch (error) {
        if (await this.outrun(claim, error)) return 'superseded';
        // A public app that does not know the showcase holds nothing of it.
        const unknown =
          error instanceof ShowcaseApiError && ['not_found', 'tenant_deleted'].includes(error.code);
        if (!unknown) throw error;
      }
      // The address is the public app's own: the site's as it reported it, the entry's under it.
      if (showcase.siteUrl) {
        const path = entryPath({ slug: claim.publishedSlug ?? 'post', key: claim.itemKey });
        const answer = await this.stillAnswers(`${showcase.siteUrl.replace(/\/+$/u, '')}${path}`);
        if (answer !== null)
          throw new TransientError(`The entry's page still answers ${answer} after its withdrawal`);
      }
    }
    const done =
      claim.postId === null
        ? await this.deps.repo.forget(claim)
        : await this.deps.repo.settle(claim, {
            status,
            skipReason: reason,
            withdrawn: true,
            updateAvailable: false,
            ...(derived ? { derived } : {}),
          });
    if (!done) return 'lost';
    if (status === 'withdrawn') this.counts.withdrawn++;
    else this.counts.held++;
    return status;
  }

  /**
   * Asks for a page that was taken down as a reader would, again after a moment while it still
   * answers. Null: it is gone (404 or 410); otherwise the status it last answered with.
   */
  private async stillAnswers(url: string): Promise<number | null> {
    for (let attempt = 1; ; attempt++) {
      const status = await this.deps.client.publicStatus(url);
      if (isGone(status)) return null;
      if (attempt >= VERIFY_TRIES) return status;
      await new Promise<void>((resolve) => this.clock.setTimeout(resolve, VERIFY_WAIT_MS));
    }
  }

  /**
   * Holds an entry back without publishing a new version. What is public stays public (a model's
   * verdict or a missing analysis never takes content down); it only learns that an update waits.
   */
  private async park(
    claim: ItemClaim,
    status: Extract<ItemStatus, 'review' | 'skipped'>,
    reason: string,
    derived?: { derived: DerivedItem; derivedInputHash: string },
  ): Promise<string> {
    if (claim.remoteRevision === null) return this.withdraw(claim, status, reason, derived);
    const done = await this.deps.repo.settle(claim, {
      status: 'published',
      skipReason: reason,
      updateAvailable: status === 'review',
      ...(derived ? { derived } : {}),
    });
    if (done) this.counts.held++;
    return done ? 'kept' : 'lost';
  }
}
