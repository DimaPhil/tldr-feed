import {
  type AssetRef,
  type AssetUpload,
  CONTRACT_VERSION,
  type ConfigPutBody,
  type ItemPutBody,
  type ItemPutResponse,
  type PlatformResponse,
  type ShowcaseConfigV1,
  type ShowcaseItemV1,
  type TenantPutBody,
  type TenantPutResponse,
  assetName,
  decideDelete,
  decidePut,
  entryPath,
  itemAssets,
  keyOfEntryPath,
  wireSchemas,
} from '@tldr-feed/showcase-contract';
import { canonicalJson, itemKeyOf } from '@tldr-feed/showcase-contract/node';
import type { Post } from '../../src/domain/models.js';
import type {
  AssetMap,
  DerivedItem,
  DraftClaim,
  ItemClaim,
  ItemContent,
  ItemIntent,
  ItemOverrides,
  ItemStatus,
  PostContext,
  ShowcaseStatus,
  TenantPush,
  TenantPushed,
  TenantSync,
} from '../../src/domain/showcase.js';
import { PRIORITY } from '../../src/domain/showcase.js';
import type { Clock } from '../../src/lib/clock.js';
import { presetConfig } from '../../src/showcase/preset-config.js';
import { ShowcaseApiError, type UploadTarget } from '../../src/showcase/showcase-client.js';
import { type PublisherDeps, ShowcasePublisher } from '../../src/showcase/showcase-publisher.js';

interface ScheduledTimer {
  id: number;
  at: number;
  interval: number | null;
  fn: () => void;
  cleared: boolean;
}

/** Deterministic virtual clock: time moves only when a test advances it. */
export class VirtualClock implements Clock {
  private time: number;
  private nextId = 1;
  private timers: ScheduledTimer[] = [];

  constructor(startMs = 1_800_000_000_000) {
    this.time = startMs;
  }

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.timers.push({ id, at: this.time + Math.max(0, ms), interval: null, fn, cleared: false });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    const timer = this.timers.find((item) => item.id === (handle as unknown as number));
    if (timer) timer.cleared = true;
  }

  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval> {
    const id = this.nextId++;
    const step = Math.max(1, ms);
    this.timers.push({ id, at: this.time + step, interval: step, fn, cleared: false });
    return id as unknown as ReturnType<typeof setInterval>;
  }

  clearInterval(handle: ReturnType<typeof setInterval>): void {
    this.clearTimeout(handle);
  }

  sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      this.setTimeout(resolve, ms);
    });

  async flush(turns = 40): Promise<void> {
    for (let i = 0; i < turns; i++) await Promise.resolve();
  }

  /** Advances virtual time by `deltaMs`, firing timers in order. */
  async advanceBy(deltaMs: number): Promise<void> {
    const target = this.time + deltaMs;
    await this.flush();
    for (;;) {
      this.timers = this.timers.filter((timer) => !timer.cleared);
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.time = next.at;
      if (next.interval === null) next.cleared = true;
      else next.at += next.interval;
      next.fn();
      await this.flush();
    }
    this.time = target;
    await this.flush();
  }
}

export interface SimShowcase {
  id: number;
  tenantId: string;
  slug: string;
  status: ShowcaseStatus;
  autoPublish: boolean;
  configGeneration: number;
  observedConfigGeneration: number;
  pushed: TenantPushed | null;
  siteUrl: string | null;
  syncError: string | null;
  config: ShowcaseConfigV1;
  live: boolean;
}

export interface SimItem {
  showcaseId: number;
  itemKey: string;
  postId: number | null;
  intent: ItemIntent;
  frozen: boolean;
  updateAvailable: boolean;
  manualException: boolean;
  overrides: ItemOverrides;
  derived: DerivedItem | null;
  derivedInputHash: string | null;
  assetMap: AssetMap | null;
  lastPublishedSnapshot: ItemContent | null;
  generation: number;
  observedGeneration: number;
  remoteRevision: number | null;
  payloadHash: string | null;
  publishedHash: string | null;
  status: ItemStatus;
  skipReason: string | null;
  priority: number;
  queuedAt: number;
  claimToken: number;
  claimedAt: number | null;
  attempts: number;
  retryAt: number | null;
  error: string | null;
}

export interface SimPost {
  id: number;
  /** Grows with every analysis; 0: not analyzed yet. */
  version: number;
  /** Length of the analysis, which a `minChars` rule decides on. */
  chars: number;
  article: Post['article'];
  frames: Post['frames'];
}

export const isDirty = (item: SimItem) =>
  item.generation > item.observedGeneration ||
  (item.postId === null && item.remoteRevision !== null);

const tenantOf = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
export const keyOfPost = (postId: number) => itemKeyOf('web', 'sim', String(postId));

/**
 * The ledger in memory, with the rules its SQL has (tested against Postgres in `test/db`): what
 * `ShowcaseRepo` gives the publisher, and what the hooks and the service do to the rows.
 */
export class SimLedger implements Record<keyof PublisherDeps['repo'], unknown> {
  readonly showcases = new Map<number, SimShowcase>();
  items: SimItem[] = [];
  readonly posts = new Map<number, SimPost>();
  /** Agent drafts waiting to be written, in order. */
  readonly drafts: DraftClaim[] = [];
  /** When the publisher called the repository. */
  readonly touches: number[] = [];
  /** Claims of runs that died: their writes do nothing and their lease runs out by itself. */
  private readonly dead = new Set<string>();
  private order = 0;

  constructor(private readonly clock: VirtualClock) {}

  private touch(): void {
    this.touches.push(this.clock.now());
  }

  addShowcase(fields: Partial<SimShowcase> = {}): SimShowcase {
    const id = this.showcases.size + 1;
    const showcase: SimShowcase = {
      id,
      tenantId: tenantOf(id),
      slug: `site${id}`,
      status: 'live',
      autoPublish: true,
      configGeneration: 1,
      observedConfigGeneration: 0,
      pushed: null,
      siteUrl: null,
      syncError: null,
      config: presetConfig(`Site ${id}`),
      live: true,
      ...fields,
    };
    this.showcases.set(id, showcase);
    return showcase;
  }

  addPost(id: number, fields: Partial<SimPost> = {}): SimPost {
    const post = { id, version: 0, chars: 400, article: null, frames: [], ...fields };
    this.posts.set(id, post);
    return post;
  }

  item(showcaseId: number, postId: number): SimItem | undefined {
    return this.items.find((item) => item.showcaseId === showcaseId && item.postId === postId);
  }

  private requeue(item: SimItem, priority: number): void {
    item.priority = priority;
    item.queuedAt = this.order++;
    item.retryAt = null;
    item.attempts = 0;
    item.error = null;
    if (item.status === 'failed') item.status = 'pending';
  }

  private insert(showcaseId: number, postId: number, intent: ItemIntent, priority: number): void {
    this.items.push({
      showcaseId,
      itemKey: keyOfPost(postId),
      postId,
      intent,
      frozen: false,
      updateAvailable: false,
      manualException: false,
      overrides: {},
      derived: null,
      derivedInputHash: null,
      assetMap: null,
      lastPublishedSnapshot: null,
      generation: 1,
      observedGeneration: 0,
      remoteRevision: null,
      payloadHash: null,
      publishedHash: null,
      status: 'pending',
      skipReason: null,
      priority,
      queuedAt: this.order++,
      claimToken: 0,
      claimedAt: null,
      attempts: 0,
      retryAt: null,
      error: null,
    });
  }

  /** `markAnalyzed`: a post's analysis finished. Returns how many rows became work. */
  analyze(postId: number, chars?: number): number {
    const post = this.posts.get(postId);
    if (!post) return 0;
    post.version++;
    if (chars !== undefined) post.chars = chars;
    let marked = 0;
    for (const item of this.items.filter((row) => row.postId === postId)) {
      if (item.frozen) item.updateAvailable = true;
      else if (item.intent !== 'withhold') {
        item.generation++;
        this.requeue(item, PRIORITY.auto);
        marked++;
      }
    }
    for (const showcase of this.showcases.values()) {
      if (showcase.status !== 'live' || !showcase.autoPublish) continue;
      if (this.item(showcase.id, postId)) continue;
      this.insert(showcase.id, postId, 'auto', PRIORITY.auto);
      marked++;
    }
    return marked;
  }

  /** `ShowcaseRepo.publish`: the Publish button. */
  publish(showcaseId: number, postId: number): void {
    const item = this.item(showcaseId, postId);
    if (!item) return this.insert(showcaseId, postId, 'publish', PRIORITY.manual);
    item.intent = 'publish';
    item.manualException = false;
    item.updateAvailable = false;
    item.skipReason = null;
    item.generation++;
    this.requeue(item, PRIORITY.manual);
  }

  /** `ShowcaseRepo.change` with `unpublish`. */
  unpublish(item: SimItem): void {
    item.intent = 'withhold';
    item.manualException = false;
    item.updateAvailable = false;
    item.generation++;
    this.requeue(item, PRIORITY.withdraw);
  }

  /** `ShowcaseRepo.change` with `acceptUpdate`: the next run derives the entry anew. */
  acceptUpdate(item: SimItem): void {
    item.updateAvailable = false;
    item.skipReason = null;
    item.derivedInputHash = null;
    item.generation++;
    this.requeue(item, PRIORITY.manual);
  }

  setOverrides(item: SimItem, overrides: ItemOverrides): void {
    item.overrides = overrides;
    item.generation++;
    this.requeue(item, PRIORITY.manual);
  }

  /** The `showcase_items_orphaned` trigger: the post (or its channel) was deleted. */
  deletePost(postId: number): void {
    this.posts.delete(postId);
    for (const item of this.items.filter((row) => row.postId === postId)) {
      if (!(item.intent === 'withhold' && item.generation > item.observedGeneration))
        item.generation++;
      item.postId = null;
      item.intent = 'withhold';
      item.manualException = false;
      item.claimedAt = null;
      item.claimToken++;
      this.requeue(item, PRIORITY.withdraw);
    }
  }

  /** `ShowcaseRepo.suspend` and `resume`. */
  setStatus(showcase: SimShowcase, status: ShowcaseStatus): void {
    showcase.status = status;
    showcase.configGeneration++;
    if (status === 'live' || status === 'draft') return;
    for (const item of this.items.filter((row) => row.showcaseId === showcase.id)) {
      item.claimedAt = null;
      item.claimToken++;
    }
  }

  /** Takes an item from the run holding it, as a second worker would after its lease expired. */
  steal(item: SimItem): void {
    item.claimedAt = null;
    item.claimToken++;
  }

  /** The process running this claim dies: nothing it writes from now on arrives. */
  kill(claim: Pick<ItemClaim, 'showcaseId' | 'itemKey' | 'claimToken'>): void {
    this.dead.add(`${claim.showcaseId}/${claim.itemKey}/${claim.claimToken}`);
  }

  retryFailed(): void {
    for (const item of this.items)
      if (item.status === 'failed') this.requeue(item, PRIORITY.manual);
  }

  private held(claim: Pick<ItemClaim, 'showcaseId' | 'itemKey' | 'claimToken'>): SimItem | null {
    this.touch();
    if (this.dead.has(`${claim.showcaseId}/${claim.itemKey}/${claim.claimToken}`)) return null;
    const item = this.items.find(
      (row) => row.showcaseId === claim.showcaseId && row.itemKey === claim.itemKey,
    );
    return item && item.claimToken === claim.claimToken && item.claimedAt !== null ? item : null;
  }

  private claimable(item: SimItem): boolean {
    const showcase = this.showcases.get(item.showcaseId)!;
    if (!isDirty(item) || item.status === 'failed' || showcase.pushed === null) return false;
    if (showcase.status === 'draft' || showcase.status === 'live') return true;
    return showcase.status === 'paused' && (item.postId === null || item.intent === 'withhold');
  }

  async unsynced(): Promise<TenantSync[]> {
    this.touch();
    return [...this.showcases.values()]
      .filter((showcase) => showcase.configGeneration > showcase.observedConfigGeneration)
      .map((showcase) => ({
        id: showcase.id,
        tenantId: showcase.tenantId,
        slug: showcase.slug,
        status: showcase.status,
        configGeneration: showcase.configGeneration,
        pushedRevision: showcase.pushed?.revision ?? null,
        pushedSlug: showcase.pushed?.slug ?? null,
        pushedStatus: showcase.pushed?.status ?? null,
        pushedLiveSite: showcase.pushed?.liveSite ?? null,
        pushedPreviewSite: showcase.pushed?.previewSite ?? null,
        liveConfig: showcase.live ? showcase.config : null,
        previewConfig: showcase.config,
      }));
  }

  async savePushes(pushes: TenantPush[]): Promise<void> {
    if (pushes.length === 0) return;
    this.touch();
    for (const push of pushes) {
      const showcase = this.showcases.get(push.id);
      if (!showcase || showcase.configGeneration !== push.generation) continue;
      // Another push of this generation was recorded first.
      if (showcase.observedConfigGeneration >= push.generation) continue;
      showcase.pushed = push.pushed && { ...push.pushed };
      showcase.siteUrl = push.pushed?.siteUrl ?? showcase.siteUrl;
      if (push.caughtUp && push.raiseAbove === null)
        showcase.observedConfigGeneration = push.generation;
      if (push.raiseAbove !== null)
        showcase.configGeneration = Math.max(showcase.configGeneration, push.raiseAbove) + 1;
      showcase.syncError = push.syncError;
    }
  }

  async claimNext(leaseMs: number): Promise<ItemClaim | null> {
    this.touch();
    const now = this.clock.now();
    const item = this.items
      .filter(
        (row) =>
          this.claimable(row) &&
          (row.retryAt === null || row.retryAt <= now) &&
          (row.claimedAt === null || row.claimedAt < now - leaseMs),
      )
      .toSorted(
        (a, b) =>
          a.priority - b.priority || a.queuedAt - b.queuedAt || a.itemKey.localeCompare(b.itemKey),
      )[0];
    if (!item) return null;
    item.claimToken++;
    item.claimedAt = now;
    item.attempts++;
    item.retryAt = null;
    const showcase = this.showcases.get(item.showcaseId)!;
    return structuredClone({
      showcaseId: item.showcaseId,
      itemKey: item.itemKey,
      claimToken: item.claimToken,
      generation: item.generation,
      attempts: item.attempts,
      postId: item.postId,
      intent: item.intent,
      frozen: item.frozen,
      manualException: item.manualException,
      status: item.status,
      overrides: item.overrides,
      derived: item.derived,
      derivedInputHash: item.derivedInputHash,
      assetMap: item.assetMap,
      remoteRevision: item.remoteRevision,
      payloadHash: item.payloadHash,
      publishedHash: item.publishedHash,
      publishedSlug: item.lastPublishedSnapshot?.slug ?? null,
      showcase: {
        id: showcase.id,
        tenantId: showcase.tenantId,
        slug: showcase.slug,
        status: showcase.status,
        siteUrl: showcase.siteUrl,
      },
      config: showcase.config,
    });
  }

  async msUntilNext(
    leaseMs: number,
    _draftLeaseMs?: number,
    _exceptDraft?: number | null,
    draftsOnly = false,
  ): Promise<number | null> {
    this.touch();
    // Drafts here are due at once and never held back, so none is ever waited for.
    if (draftsOnly) return null;
    const now = this.clock.now();
    const due = this.items
      .filter((row) => this.claimable(row))
      .map((row) =>
        row.claimedAt !== null && row.claimedAt >= now - leaseMs
          ? row.claimedAt + leaseMs
          : (row.retryAt ?? now),
      );
    return due.length === 0 ? null : Math.min(...due) - now;
  }

  async renew(claim: ItemClaim): Promise<boolean> {
    const item = this.held(claim);
    if (item) item.claimedAt = this.clock.now();
    return item !== null;
  }

  async saveDerived(
    claim: ItemClaim,
    derived: {
      derived: DerivedItem;
      derivedInputHash: string;
      assetMap: AssetMap;
      payloadHash: string;
    },
  ): Promise<boolean> {
    const item = this.held(claim);
    if (item) Object.assign(item, structuredClone(derived));
    return item !== null;
  }

  private finish(item: SimItem): void {
    item.claimedAt = null;
    item.retryAt = null;
    item.attempts = 0;
    item.error = null;
  }

  async completePublish(
    claim: ItemClaim,
    snapshot: ItemContent,
    publishedHash: string,
    updateAvailable: boolean | null,
  ): Promise<boolean> {
    const item = this.held(claim);
    if (!item) return false;
    item.observedGeneration = claim.generation;
    item.remoteRevision = claim.generation;
    item.status = 'published';
    item.lastPublishedSnapshot = structuredClone(snapshot);
    item.publishedHash = publishedHash;
    item.skipReason = null;
    if (updateAvailable !== null) item.updateAvailable = updateAvailable;
    this.finish(item);
    return true;
  }

  async settle(
    claim: ItemClaim,
    outcome: {
      status: ItemStatus;
      skipReason: string | null;
      withdrawn?: boolean;
      updateAvailable?: boolean;
      derived?: { derived: DerivedItem; derivedInputHash: string };
    },
  ): Promise<boolean> {
    const item = this.held(claim);
    if (!item) return false;
    item.observedGeneration = claim.generation;
    item.status = outcome.status;
    item.skipReason = outcome.skipReason;
    if (outcome.withdrawn) {
      item.remoteRevision = null;
      item.payloadHash = null;
      item.publishedHash = null;
    }
    if (outcome.updateAvailable !== undefined) item.updateAvailable = outcome.updateAvailable;
    if (outcome.derived) Object.assign(item, structuredClone(outcome.derived));
    if (item.status === 'published' && item.remoteRevision === null)
      throw new Error('check violated: published without a remote revision');
    this.finish(item);
    return true;
  }

  async forget(claim: ItemClaim): Promise<boolean> {
    const item = this.held(claim);
    if (!item || item.postId !== null) return false;
    this.items = this.items.filter((row) => row !== item);
    return true;
  }

  async release(claim: ItemClaim): Promise<void> {
    const item = this.held(claim);
    if (!item) return;
    item.claimedAt = null;
    item.attempts = Math.max(item.attempts - 1, 0);
  }

  async retryLater(claim: ItemClaim, error: string, delayMs: number): Promise<void> {
    const item = this.held(claim);
    if (!item) return;
    item.claimedAt = null;
    item.error = error;
    item.retryAt = this.clock.now() + delayMs;
  }

  async fail(claim: ItemClaim, error: string): Promise<void> {
    const item = this.held(claim);
    if (!item) return;
    item.status = 'failed';
    item.error = error;
    item.claimedAt = null;
    item.retryAt = null;
  }

  async bumpGeneration(claim: ItemClaim, above: number): Promise<void> {
    const item = this.held(claim);
    if (!item) return;
    item.generation = Math.max(item.generation, above) + 1;
    item.claimedAt = null;
    item.attempts = Math.max(item.attempts - 1, 0);
  }

  async postContext(_showcaseId: number, postId: number): Promise<PostContext | null> {
    this.touch();
    if (!this.posts.has(postId)) return null;
    return {
      channel: {
        id: 1,
        provider: 'web',
        externalId: 'sim',
        handle: 'sim',
        url: 'https://source.example/sim',
        title: 'Sim channel',
      },
      topicTitle: null,
      categoryIds: [],
      member: true,
      transcript: null,
    };
  }

  async claimDraft(): Promise<DraftClaim | null> {
    this.touch();
    return this.drafts.shift() ?? null;
  }

  /** `PostsRepo.get`. */
  async get(postId: number): Promise<Post | null> {
    this.touch();
    const post = this.posts.get(postId);
    if (!post) return null;
    return {
      id: post.id,
      channelId: 1,
      channelProvider: 'web',
      topic: null,
      externalId: String(post.id),
      publishedAt: new Date(1_790_000_000_000 + post.id * 60_000),
      title: null,
      text: `Original text of post ${post.id}`,
      url: `https://source.example/p/${post.id}`,
      links: [],
      status: 'done',
      summary:
        post.version === 0
          ? null
          : `Analysis ${post.version} of post ${post.id}. `.padEnd(post.chars, 'x'),
      categories: [],
      error: null,
      analysisRun: post.version,
      claimToken: 0,
      attempts: 0,
      retryAt: null,
      forceFresh: false,
      analyzedAt: new Date(1_790_000_000_000),
      article: post.article,
      frames: post.frames,
      transcript: null,
      media: [],
    };
  }
}

export type SimRequest =
  | { kind: 'platform' }
  | { kind: 'putTenant'; tenantId: string }
  | { kind: 'deleteTenant'; tenantId: string; revision: number }
  | { kind: 'putConfig'; tenantId: string }
  | { kind: 'assetsMissing'; tenantId: string }
  | { kind: 'upload'; tenantId: string; name: string }
  | { kind: 'putItem'; tenantId: string; key: string; revision: number }
  | { kind: 'deleteItem'; tenantId: string; key: string; revision: number }
  | { kind: 'publicStatus'; url: string };

interface StoredItem {
  revision: number;
  deleted: boolean;
  payloadHash: string | null;
  item: ShowcaseItemV1 | null;
}

const conflict = (
  code: 'stale_revision' | 'digest_conflict',
  currentRevision: number,
): ShowcaseApiError => new ShowcaseApiError(409, code, code, undefined, currentRevision);

/**
 * The public app in memory: the revision rules of the contract (`decidePut`, `decideDelete`), the
 * request schemas of the contract version, and a reader's view of the pages. `before` runs as a
 * request leaves and `after` once the app applied it: where tests inject faults and races.
 */
export class FakePublicApp implements Record<keyof PublisherDeps['client'], unknown> {
  readonly origin = 'https://sim.example';
  /** `deleted`: a tombstone, which only keeps the revision the showcase was deleted at. */
  readonly tenants = new Map<
    string,
    {
      slug: string;
      status: ShowcaseStatus;
      revision: number;
      live: number;
      preview: number;
      deleted?: boolean;
    }
  >();
  readonly items = new Map<string, StoredItem>();
  readonly assets = new Set<string>();
  readonly log: SimRequest[] = [];
  /** Broken promises of the app or the publisher; empty in a correct run. */
  readonly violations: string[] = [];
  platformAnswer: PlatformResponse = {
    baseDomain: 'sim.example',
    contract: { min: CONTRACT_VERSION, max: CONTRACT_VERSION },
    archetypes: [],
    mediaBaseUrl: 'https://media.sim.example',
    assetUpload: 'presigned',
    routing: 'path',
  };
  configured = true;
  /** How direct uploads are answered; tests set `proxy` or a status to refuse them. */
  uploads: 'presigned' | 'proxy' = 'presigned';
  before: (request: SimRequest) => void | Promise<void> = () => {};
  after: (request: SimRequest) => void | Promise<void> = () => {};

  private readonly wire = wireSchemas(CONTRACT_VERSION)!;

  private async exchange<T>(request: SimRequest, apply: () => T): Promise<T> {
    this.log.push(request);
    await this.before(request);
    const answer = apply();
    await this.after(request);
    return answer;
  }

  private checked<T>(schema: { safeParse(value: unknown): { success: boolean } }, body: T): T {
    if (!schema.safeParse(body).success)
      this.violations.push(`a request body does not match the contract: ${canonicalJson(body)}`);
    return body;
  }

  itemOf(tenantId: string, key: string): StoredItem | undefined {
    return this.items.get(`${tenantId}/${key}`);
  }

  /** Entries a reader could open on a tenant, by key. */
  liveKeys(tenantId: string): string[] {
    return [...this.items]
      .filter(([id, item]) => id.startsWith(`${tenantId}/`) && !item.deleted)
      .map(([id]) => id.slice(tenantId.length + 1));
  }

  /** The showcase a request other than its own `PUT` and `DELETE` is for: one that exists. */
  private tenantOf(tenantId: string) {
    const tenant = this.tenants.get(tenantId);
    if (!tenant) throw new ShowcaseApiError(404, 'not_found', 'not_found: no such showcase');
    if (tenant.deleted)
      throw new ShowcaseApiError(410, 'tenant_deleted', 'tenant_deleted: the showcase was deleted');
    return tenant;
  }

  /** Showcases a reader can open. */
  liveTenants(): string[] {
    return [...this.tenants]
      .filter(([, tenant]) => !tenant.deleted && tenant.status === 'live')
      .map(([id]) => id);
  }

  private store(id: string, next: StoredItem): void {
    const held = this.items.get(id);
    if (held && next.revision < held.revision)
      this.violations.push(`revision of ${id} went from ${held.revision} to ${next.revision}`);
    this.items.set(id, next);
  }

  async isConfigured(): Promise<boolean> {
    return this.configured;
  }

  platform(): Promise<PlatformResponse> {
    return this.exchange({ kind: 'platform' }, () => this.platformAnswer);
  }

  putTenant(tenantId: string, body: TenantPutBody): Promise<TenantPutResponse> {
    return this.exchange({ kind: 'putTenant', tenantId }, () => {
      this.checked(this.wire.tenantPut, body);
      const held = this.tenants.get(tenantId);
      const sameContent = held?.slug === body.slug && held.status === body.status;
      const decision = decidePut(
        held ? { revision: held.revision, deleted: held.deleted ?? false } : null,
        body.revision,
        sameContent,
      );
      if (decision.outcome === 'conflict') throw conflict(decision.code, decision.currentRevision);
      for (const [other, tenant] of this.tenants)
        if (other !== tenantId && !tenant.deleted && tenant.slug === body.slug)
          throw new ShowcaseApiError(409, 'slug_taken', `slug_taken: ${body.slug} is taken`);
      this.tenants.set(tenantId, {
        live: 0,
        preview: 0,
        ...held,
        slug: body.slug,
        status: body.status,
        revision: body.revision,
        deleted: false,
      });
      return { tenantId, ...body, url: `${this.origin}/s/${body.slug}` };
    });
  }

  /** `ShowcaseClient.deleteTenant`: a tombstone, also for a showcase never seen. */
  deleteTenant(tenantId: string, revision: number): Promise<void> {
    return this.exchange({ kind: 'deleteTenant', tenantId, revision }, () => {
      const held = this.tenants.get(tenantId);
      const decision = decideDelete(
        held ? { revision: held.revision, deleted: held.deleted ?? false } : null,
        revision,
      );
      if (decision.outcome === 'conflict') throw conflict(decision.code, decision.currentRevision);
      this.tenants.set(tenantId, {
        slug: '',
        status: 'archived',
        revision,
        live: 0,
        preview: 0,
        deleted: true,
      });
      for (const stored of [this.items, this.assets])
        for (const id of stored.keys()) if (id.startsWith(`${tenantId}/`)) stored.delete(id);
    });
  }

  putConfig(tenantId: string, body: ConfigPutBody): Promise<void> {
    return this.exchange({ kind: 'putConfig', tenantId }, () => {
      this.checked(this.wire.configPut, body);
      const tenant = this.tenantOf(tenantId);
      if (body.revision < tenant[body.channel])
        throw conflict('stale_revision', tenant[body.channel]);
      tenant[body.channel] = body.revision;
    });
  }

  assetsMissing(tenantId: string, assets: AssetUpload[]): Promise<UploadTarget[]> {
    return this.exchange({ kind: 'assetsMissing', tenantId }, () => {
      this.checked(this.wire.assetsMissing, { assets });
      return assets
        .filter((asset) => !this.assets.has(`${tenantId}/${assetName(asset)}`))
        .map((asset) => ({
          sha256: asset.sha256,
          ext: asset.ext,
          via: this.uploads,
          uploadUrl: `https://storage.sim.example/${tenantId}/${assetName(asset)}`,
          headers: { 'content-type': 'image/webp' },
          expiresAt: null,
        }));
    });
  }

  uploadAsset(tenantId: string, target: UploadTarget, _data: Uint8Array): Promise<void> {
    const name = assetName(target);
    return this.exchange({ kind: 'upload', tenantId, name }, () => {
      this.assets.add(`${tenantId}/${name}`);
    });
  }

  putAsset(tenantId: string, asset: Pick<AssetRef, 'sha256' | 'ext'>): Promise<void> {
    const name = assetName(asset);
    return this.exchange({ kind: 'upload', tenantId, name }, () => {
      this.assets.add(`${tenantId}/${name}`);
    });
  }

  putItem(tenantId: string, body: ItemPutBody): Promise<ItemPutResponse> {
    const { key, revision } = body.item;
    return this.exchange({ kind: 'putItem', tenantId, key, revision }, () => {
      this.checked(this.wire.itemPut, body);
      const tenant = this.tenantOf(tenantId);
      const id = `${tenantId}/${key}`;
      const held = this.items.get(id) ?? null;
      const decision = decidePut(held, revision, held?.payloadHash === body.payloadHash);
      if (decision.outcome === 'conflict') throw conflict(decision.code, decision.currentRevision);
      const missing = itemAssets(body.item)
        .map(assetName)
        .filter((name) => !this.assets.has(`${tenantId}/${name}`));
      if (missing.length > 0)
        throw new ShowcaseApiError(
          422,
          'missing_assets',
          'missing_assets',
          undefined,
          undefined,
          missing,
        );
      if (decision.outcome === 'apply')
        this.store(id, {
          revision,
          deleted: false,
          payloadHash: body.payloadHash,
          item: body.item,
        });
      return {
        key,
        revision,
        applied: decision.outcome === 'apply',
        url: `${this.origin}/s/${tenant.slug}${entryPath(body.item)}`,
      };
    });
  }

  deleteItem(tenantId: string, key: string, revision: number): Promise<void> {
    return this.exchange({ kind: 'deleteItem', tenantId, key, revision }, () => {
      this.tenantOf(tenantId);
      const id = `${tenantId}/${key}`;
      const decision = decideDelete(this.items.get(id) ?? null, revision);
      if (decision.outcome === 'conflict') throw conflict(decision.code, decision.currentRevision);
      if (decision.outcome === 'apply')
        this.store(id, { revision, deleted: true, payloadHash: null, item: null });
    });
  }

  /** What a reader without a preview link gets: only live sites serve their entries. */
  publicStatus(url: string): Promise<number> {
    return this.exchange({ kind: 'publicStatus', url }, () => {
      const match = /^https:\/\/sim\.example\/s\/([^/]+)(?:\/p\/(.+))?$/u.exec(url);
      const found = [...this.tenants].find(
        ([, tenant]) => !tenant.deleted && tenant.slug === match?.[1],
      );
      if (!match || !found || found[1].status !== 'live') return 404;
      if (match[2] === undefined) return 200;
      const key = keyOfEntryPath(match[2]);
      const item = key === null ? undefined : this.itemOf(found[0], key);
      return item && !item.deleted ? 200 : 404;
    });
  }
}

/** A model whose answers are scripted: each call takes the next one (an `Error` is thrown). */
export class ScriptedLlm {
  readonly calls: { system: string; prompt: string }[] = [];
  answers: (string | Error)[] = [];

  async complete(request: { system: string; prompt: string }): Promise<string> {
    this.calls.push({ system: request.system, prompt: request.prompt });
    const answer = this.answers.shift();
    if (answer === undefined) throw new Error('The scripted model has no answer left');
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

const MINUTE = 60_000;

/** The real publisher over the in-memory ledger and public app, under a virtual clock. */
export function publisherHarness(options: { concurrency?: number } = {}) {
  const clock = new VirtualClock();
  const ledger = new SimLedger(clock);
  const app = new FakePublicApp();
  const llm = new ScriptedLlm();
  const settings: Record<string, string> = {};
  const images: PublisherDeps['images'] = {
    frame: async (frame) => ({
      sha256: frame.frameId,
      ext: 'webp',
      width: frame.width,
      height: frame.height,
    }),
    cover: async () => ({ cover: null, assetMap: {} }),
    read: async (ref) => ({
      data: new Uint8Array([1, 2, 3]),
      upload: { sha256: ref.sha256, ext: ref.ext, bytes: 3, width: ref.width, height: ref.height },
    }),
  };
  /** The drafts the publisher handed to the agent, by id; each one is saved. */
  const drafted: number[] = [];
  const publisher = new ShowcasePublisher(
    {
      repo: ledger,
      posts: ledger,
      client: app,
      images,
      llms: { get: () => llm } as unknown as PublisherDeps['llms'],
      settings: { get: async (key) => settings[key] ?? null },
      drafter: {
        run: async (claim) => {
          drafted.push(claim.id);
          return true;
        },
      },
    },
    { clock, idleMs: 30 * MINUTE, concurrency: options.concurrency ?? 2 },
  );
  /** Lets the publisher finish what it can do without time passing. */
  const settle = async () => {
    publisher.wake();
    await clock.advanceBy(0);
  };
  return { clock, ledger, app, llm, settings, publisher, settle, drafted };
}
