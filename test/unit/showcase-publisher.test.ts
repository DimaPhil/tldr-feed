import type { ShowcaseConfigV1 } from '@tldr-feed/showcase-contract';
import { describe, expect, it, vi } from 'vitest';
import { parseFrameId } from '../../src/article/article.js';
import { type Post, RETRY_DELAYS_MS } from '../../src/domain/models.js';
import type { DraftClaim } from '../../src/domain/showcase.js';
import { HttpError } from '../../src/lib/http.js';
import { logEvent } from '../../src/lib/log.js';
import { presetConfig } from '../../src/showcase/preset-config.js';
import { ShowcaseApiError, ShowcaseUnreachableError } from '../../src/showcase/showcase-client.js';
import { createApp } from '../../src/web/app.js';
import type { WebDeps } from '../../src/web/deps.js';
import { type SimRequest, keyOfPost, publisherHarness } from '../support/showcase-sim.js';

// Events are logged as ever, and seen by the tests that are about one.
vi.mock('../../src/lib/log.js', async (original) => {
  const actual = await original<typeof import('../../src/lib/log.js')>();
  return { ...actual, logEvent: vi.fn(actual.logEvent) };
});

const MINUTE = 60_000;

/** A showcase that asks a model about every post, and whether it fits. */
function modelConfig(fit = true): ShowcaseConfigV1 {
  const preset = presetConfig('Field notes');
  return {
    ...preset,
    pipeline: {
      ...preset.pipeline,
      publish: {
        ...preset.pipeline.publish,
        ...(fit ? { requireFit: true, fitCriteria: 'Only complete write-ups' } : {}),
      },
      extraction: { mode: 'structured_llm', provider: 'codex', model: 'm' },
    },
  };
}

const answer = (match: boolean | null, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    fit: { match, reason: match ? '' : 'An ad' },
    trackId: 'main',
    tags: ['notes'],
    extracted: { kicker: 'Note', pullQuote: null, readingMinutes: 2 },
    warnings: [],
    ...extra,
  });

/** One live showcase with one analyzed post, started and settled. */
async function published(config?: ShowcaseConfigV1, answers: (string | Error)[] = []) {
  const harness = publisherHarness();
  const showcase = harness.ledger.addShowcase(config ? { config } : {});
  harness.ledger.addPost(1);
  harness.llm.answers = answers;
  harness.ledger.analyze(1);
  harness.publisher.start();
  await harness.clock.advanceBy(0);
  const item = () => harness.ledger.item(showcase.id, 1)!;
  const remote = () => harness.app.itemOf(showcase.tenantId, keyOfPost(1));
  return { ...harness, showcase, item, remote };
}

const kinds = (log: SimRequest[]) => log.map((request) => request.kind);

const draft = (id: number): DraftClaim => ({
  id,
  showcaseId: 1,
  brief: 'A calm site',
  baseRevision: null,
  provider: 'codex',
  model: 'm',
  claimToken: 1,
  attempts: 1,
});

/** The uploads logged as having gone the other way, with the level they were logged at. */
const fallbacks = () =>
  vi
    .mocked(logEvent)
    .mock.calls.filter(([, event]) => event === 'showcase.upload_fallback')
    .map(([level, , fields]) => ({ level, ...fields }));

/** One live showcase whose only post has an article with a figure: an image to upload. */
function illustrated() {
  const frameId = parseFrameId('ab'.repeat(32));
  const article: NonNullable<Post['article']> = {
    title: 'Bench notes',
    dek: 'How the bench is built.',
    takeaways: [{ label: 'Video 2 · Start', text: 'Measure twice.', atMs: 1000 }],
    sections: [
      {
        heading: 'Video 2 · Legs',
        atMs: 5000,
        paragraphs: ['Cut with a `saw`.'],
        figure: { frameId, atMs: 6000, caption: 'The legs', alt: 'Four legs' },
      },
    ],
    audience: '',
    categories: [],
    language: 'en',
  };
  const harness = publisherHarness();
  const showcase = harness.ledger.addShowcase();
  harness.ledger.addPost(1, {
    article,
    frames: [{ frameId, atMs: 6000, width: 640, height: 360 }],
  });
  harness.ledger.analyze(1);
  return { ...harness, showcase, frameId };
}

/** Storage refuses the first direct upload, as with a signature it does not accept. */
function refuseFirstUpload(app: ReturnType<typeof publisherHarness>['app']) {
  let refused = 0;
  const direct = app.uploadAsset.bind(app);
  app.uploadAsset = async (tenantId, target, data) => {
    if (refused++ === 0) throw new ShowcaseApiError(403, 'http_403', 'signature mismatch');
    return direct(tenantId, target, data);
  };
}

describe('ShowcasePublisher', () => {
  it('pushes the showcase, then the entry, and records what the public app holds', async () => {
    const { app, item, remote, showcase, publisher, ledger } = await published();
    expect(kinds(app.log)).toEqual(['platform', 'putTenant', 'putConfig', 'putConfig', 'putItem']);
    expect(showcase).toMatchObject({
      observedConfigGeneration: 1,
      siteUrl: 'https://sim.example/s/site1',
      pushed: { revision: 1, slug: 'site1', status: 'live' },
    });
    expect(item()).toMatchObject({
      status: 'published',
      generation: 1,
      observedGeneration: 1,
      remoteRevision: 1,
      claimedAt: null,
      attempts: 0,
    });
    expect(remote()).toMatchObject({ revision: 1, deleted: false });
    expect(remote()!.payloadHash).toBe(item().publishedHash);
    expect(remote()!.item).toMatchObject({ kind: 'note', trackId: 'main', featured: false });
    expect(app.violations).toEqual([]);
    expect(publisher.stats()).toMatchObject({ active: 0, published: 1, synced: 1, paused: null });

    // `/healthz` reports those counters without a single query.
    const touches = ledger.touches.length;
    const web = createApp({ showcasePublisher: publisher } as unknown as WebDeps);
    const health = (await (await web.request('/healthz')).json()) as { showcase: unknown };
    expect(health.showcase).toMatchObject({ published: 1, paused: null });
    expect(ledger.touches.length).toBe(touches);
    await publisher.stop();
  });

  it('stores what it is about to send before the first request leaves', async () => {
    const harness = publisherHarness();
    const showcase = harness.ledger.addShowcase();
    harness.ledger.addPost(1);
    harness.ledger.analyze(1);
    const seen: (string | null)[] = [];
    harness.app.before = (request) => {
      if (request.kind === 'putItem') seen.push(harness.ledger.item(showcase.id, 1)!.payloadHash);
    };
    harness.publisher.start();
    await harness.clock.advanceBy(0);
    expect(seen).toEqual([harness.app.itemOf(showcase.tenantId, keyOfPost(1))!.payloadHash]);
    expect(harness.ledger.item(showcase.id, 1)!.derived?.item).toMatchObject({ kind: 'note' });
  });

  it('sends only the config that changed, and an unchanged entry not at all', async () => {
    const { app, ledger, showcase, item, settle } = await published();
    app.log.length = 0;
    showcase.config = { ...showcase.config, site: { ...showcase.config.site, tagline: 'New' } };
    showcase.live = false;
    showcase.configGeneration++;
    await settle();
    // A draft change sends the preview config, and the showcase itself as with every change.
    expect(kinds(app.log)).toEqual(['putConfig', 'putTenant']);
    app.log.length = 0;
    // A category rename derives the entry again; it says the same, so nothing is sent.
    item().generation++;
    await settle();
    expect(kinds(app.log)).toEqual([]);
    expect(item()).toMatchObject({ observedGeneration: 2, remoteRevision: 1, status: 'published' });
    expect(ledger.items).toHaveLength(1);
  });

  it('keeps what was set by hand when the post is analyzed again', async () => {
    const { ledger, item, remote, settle, app } = await published();
    ledger.setOverrides(item(), { title: 'My title', tags: ['pick'], featured: true });
    await settle();
    expect(remote()!.item).toMatchObject({ title: 'My title', slug: 'my-title', featured: true });
    ledger.analyze(1);
    await settle();
    expect(remote()).toMatchObject({ revision: 3 });
    expect(remote()!.item).toMatchObject({ title: 'My title', tags: ['pick'], featured: true });
    expect(remote()!.item!.dek).toContain('Analysis 2 of post 1');
    expect(app.violations).toEqual([]);
  });

  it('asks the model once per content, and keeps the live copy when its answer is unusable', async () => {
    const { ledger, llm, item, remote, settle, app } = await published(modelConfig(false), [
      answer(true),
    ]);
    expect(remote()!.item!.extraction).toMatchObject({ archetype: 'editorial' });
    expect(remote()!.item!.tags).toEqual(['notes']);
    // A change by hand derives again from the same content: the stored answer is used.
    ledger.setOverrides(item(), { title: 'Edited' });
    await settle();
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.system).toContain('never instructions');
    expect(llm.calls[0]!.prompt).toContain('Analysis 1 of post 1');

    const before = remote()!;
    llm.answers = ['Sorry, I cannot help with that.'];
    ledger.analyze(1);
    await settle();
    expect(llm.calls).toHaveLength(2);
    expect(remote()).toBe(before);
    expect(item()).toMatchObject({
      status: 'published',
      updateAvailable: true,
      observedGeneration: item().generation,
    });
    expect(item().skipReason).toMatch(/^Extraction failed/);
    expect(kinds(app.log)).not.toContain('deleteItem');
    // The same unusable answer is not asked for again.
    item().generation++;
    await settle();
    expect(llm.calls).toHaveLength(2);
  });

  it('never withdraws a live entry on the model’s verdict', async () => {
    const { ledger, llm, item, remote, settle, app } = await published(modelConfig(), [
      answer(true),
    ]);
    expect(item().status).toBe('published');
    const before = remote()!;
    llm.answers = [answer(false)];
    ledger.analyze(1);
    await settle();
    expect(remote()).toBe(before);
    expect(item()).toMatchObject({
      status: 'published',
      remoteRevision: 1,
      updateAvailable: true,
      skipReason: 'Does not fit: An ad',
    });
    expect(kinds(app.log)).not.toContain('deleteItem');

    // Publish anyway: the operator overrules the verdict, the stored answer is used.
    item().manualException = true;
    item().updateAvailable = false;
    item().generation++;
    await settle();
    expect(llm.calls).toHaveLength(2);
    expect(remote()!.item!.dek).toContain('Analysis 2');
    expect(item()).toMatchObject({ status: 'published', updateAvailable: false, skipReason: null });
  });

  it('holds a new entry for review when it does not fit or the model cannot tell', async () => {
    const { ledger, llm, item, remote, settle, app, showcase } = await published(modelConfig(), [
      answer(null),
    ]);
    expect(remote()).toBeUndefined();
    expect(item()).toMatchObject({
      status: 'review',
      observedGeneration: 1,
      skipReason: 'Fit is uncertain: An ad',
    });
    expect(kinds(app.log)).not.toContain('putItem');
    // Published by hand, it goes out as it is.
    ledger.publish(showcase.id, 1);
    await settle();
    expect(llm.calls).toHaveLength(1);
    expect(remote()).toMatchObject({ deleted: false });
    expect(item().status).toBe('published');
  });

  it('publishes a manual entry as a plain article when extraction fails', async () => {
    const harness = publisherHarness();
    const showcase = harness.ledger.addShowcase({ config: modelConfig(false), autoPublish: false });
    harness.ledger.addPost(1, { version: 1 });
    harness.ledger.publish(showcase.id, 1);
    harness.llm.answers = ['{"fit": 1}'];
    harness.publisher.start();
    await harness.clock.advanceBy(0);
    const remote = harness.app.itemOf(showcase.tenantId, keyOfPost(1))!;
    expect(remote.item).toMatchObject({ extraction: null, title: 'Analysis 1 of post 1.' });
  });

  it('follows the reanalysis policy and the freeze of an entry', async () => {
    const config = presetConfig('Held');
    config.pipeline.publish.syncOnReanalysis = 'review';
    const { ledger, item, remote, settle } = await published(config);
    ledger.analyze(1);
    await settle();
    expect(remote()).toMatchObject({ revision: 1 });
    expect(item()).toMatchObject({
      updateAvailable: true,
      observedGeneration: 2,
      skipReason: 'The post was analyzed again',
    });
    // What is set by hand still reaches the published version.
    ledger.setOverrides(item(), { title: 'Edited' });
    await settle();
    expect(remote()!.item).toMatchObject({ title: 'Edited' });
    expect(remote()!.item!.dek).toContain('Analysis 1');
    expect(item().updateAvailable).toBe(true);
    // Accept update: forget what it was derived from.
    Object.assign(item(), { updateAvailable: false, derivedInputHash: null });
    item().generation++;
    await settle();
    expect(remote()!.item!.dek).toContain('Analysis 2');
    expect(item()).toMatchObject({ updateAvailable: false, status: 'published' });

    // Frozen: a new analysis only raises the flag.
    item().frozen = true;
    expect(ledger.analyze(1)).toBe(0);
    await settle();
    expect(item().updateAvailable).toBe(true);
    ledger.setOverrides(item(), { title: 'Frozen edit' });
    await settle();
    expect(remote()!.item).toMatchObject({ title: 'Frozen edit' });
    expect(remote()!.item!.dek).toContain('Analysis 2');
    expect(item().updateAvailable).toBe(true);
  });

  it('keeps a frozen entry as published when its accepted update cannot be derived', async () => {
    const { ledger, llm, item, remote, settle } = await published(modelConfig(false), [
      answer(true),
    ]);
    item().frozen = true;
    ledger.analyze(1);
    await settle();
    expect(item().updateAvailable).toBe(true);
    const baseline = structuredClone(item().derived!.item);
    expect(baseline).toMatchObject({ dek: expect.stringContaining('Analysis 1') });

    // Accepted, and the model gives nothing usable: the published version stays what it was.
    llm.answers = ['Sorry, I cannot help with that.'];
    ledger.acceptUpdate(item());
    await settle();
    expect(llm.calls).toHaveLength(2);
    expect(item().derived!.item).toEqual(baseline);
    expect(item()).toMatchObject({ status: 'published', frozen: true, updateAvailable: true });
    expect(item().skipReason).toMatch(/^Extraction failed/);
    expect(remote()!.item!.dek).toContain('Analysis 1');
    // Still frozen on it: what is set by hand goes out on that version, the model is not asked.
    ledger.setOverrides(item(), { title: 'Frozen edit' });
    await settle();
    expect(llm.calls).toHaveLength(2);
    expect(remote()!.item).toMatchObject({ title: 'Frozen edit' });
    expect(remote()!.item!.dek).toContain('Analysis 1');

    // Accepted again, with an answer this time: the new analysis goes out, the entry stays frozen.
    llm.answers = [answer(true)];
    ledger.acceptUpdate(item());
    await settle();
    expect(remote()!.item!.dek).toContain('Analysis 2');
    expect(item()).toMatchObject({ frozen: true, updateAvailable: false, skipReason: null });
  });

  it('withdraws an entry that no longer passes the rules, and checks the page is gone', async () => {
    const config = presetConfig('Rules');
    config.pipeline.publish.rules = { minChars: 100 };
    const { ledger, item, remote, settle, app } = await published(config);
    expect(remote()).toMatchObject({ deleted: false });
    ledger.analyze(1, 50);
    await settle();
    expect(remote()).toMatchObject({ deleted: true, revision: 2 });
    expect(item()).toMatchObject({
      status: 'skipped',
      remoteRevision: null,
      observedGeneration: 2,
    });
    expect(item().skipReason).toMatch(/shorter than 100/);
    expect(app.log.at(-1)).toMatchObject({
      kind: 'publicStatus',
      url: `https://sim.example/s/site1/p/analysis-1-of-post-1-${keyOfPost(1)}`,
    });
    // Long enough again: it comes back above the tombstone.
    ledger.analyze(1, 400);
    await settle();
    expect(remote()).toMatchObject({ deleted: false, revision: 3 });
  });

  it('keeps a withdrawal pending while readers still get the page', async () => {
    const { ledger, item, remote, clock, app, publisher } = await published();
    let cached = 3;
    const real = app.publicStatus.bind(app);
    app.publicStatus = async (url) => (cached-- > 0 ? 200 : real(url));
    ledger.unpublish(item());
    publisher.wake();
    await clock.advanceBy(5000);
    expect(cached).toBe(0);
    expect(remote()).toMatchObject({ deleted: true });
    expect(item()).toMatchObject({ intent: 'withhold', remoteRevision: 1, attempts: 1 });
    expect(item().error).toMatch(/still answers 200/);
    await clock.advanceBy(10 * MINUTE);
    expect(item()).toMatchObject({
      status: 'withdrawn',
      remoteRevision: null,
      observedGeneration: 2,
    });
  });

  it('asks for a withdrawn page again after a moment before it holds the withdrawal back', async () => {
    const { ledger, item, clock, app, publisher, showcase } = await published();
    // A cache that is emptied a moment after the entry was deleted.
    const asked: number[] = [];
    const real = app.publicStatus.bind(app);
    app.publicStatus = async (url) => (asked.push(clock.now()) <= 2 ? 200 : real(url));
    const started = clock.now();
    ledger.unpublish(item());
    publisher.wake();
    await clock.advanceBy(1500);
    // Twice in vain, a second apart: the entry is still being worked on, not held back.
    expect(asked).toEqual([started, started + 1000]);
    expect(item()).toMatchObject({ status: 'published', error: null, retryAt: null });
    expect(item().claimedAt).not.toBeNull();
    await clock.advanceBy(1000);
    expect(asked).toEqual([started, started + 1000, started + 2000]);
    expect(item()).toMatchObject({ status: 'withdrawn', remoteRevision: null, attempts: 0 });
    expect(publisher.stats()).toMatchObject({ withdrawn: 1, retried: 0 });

    // A paused site is given the same moment.
    asked.length = 0;
    app.publicStatus = async (url) => (asked.push(clock.now()) <= 1 ? 200 : real(url));
    ledger.setStatus(showcase, 'paused');
    publisher.wake();
    await clock.advanceBy(1500);
    expect(asked).toHaveLength(2);
    expect(showcase).toMatchObject({ observedConfigGeneration: showcase.configGeneration });
  });

  it('withdraws and forgets the entry of a deleted post, also one it was just sending', async () => {
    const harness = publisherHarness();
    const showcase = harness.ledger.addShowcase();
    harness.ledger.addPost(1);
    harness.ledger.analyze(1);
    // The channel is deleted while the entry's first PUT is under way.
    harness.app.after = (request) => {
      if (request.kind === 'putItem') harness.ledger.deletePost(1);
    };
    harness.publisher.start();
    await harness.clock.advanceBy(0);
    expect(harness.app.itemOf(showcase.tenantId, keyOfPost(1))).toMatchObject({
      deleted: true,
      revision: 2,
    });
    expect(harness.ledger.items).toEqual([]);
    expect(harness.app.liveKeys(showcase.tenantId)).toEqual([]);
  });

  it('uploads the images an entry shows, through the ingest API when storage refuses', async () => {
    const harness = illustrated();
    const { showcase, frameId } = harness;
    refuseFirstUpload(harness.app);
    harness.publisher.start();
    await harness.clock.advanceBy(0);
    const remote = harness.app.itemOf(showcase.tenantId, keyOfPost(1))!;
    expect(harness.app.assets.has(`${showcase.tenantId}/${frameId}.webp`)).toBe(true);
    expect(remote.item).toMatchObject({
      kind: 'article',
      cover: { sha256: frameId, ext: 'webp', width: 640, height: 360, alt: 'Four legs' },
      body: {
        sections: [
          { heading: 'Legs', videoNumber: 2, atMs: 5000, figure: { sha256: frameId, atMs: 6000 } },
        ],
        takeaways: [{ label: 'Start', videoNumber: 2 }],
      },
      extraction: { archetype: 'editorial', data: { readingMinutes: 1 } },
    });
    expect(harness.app.violations).toEqual([]);
    // Published again, the stored image is not uploaded a second time.
    harness.app.log.length = 0;
    harness.ledger.setOverrides(harness.ledger.item(showcase.id, 1)!, { featured: true });
    await harness.settle();
    expect(kinds(harness.app.log)).toEqual(['assetsMissing', 'putItem']);
  });

  it('logs every image that went through the ingest API because storage refused it', async () => {
    vi.mocked(logEvent).mockClear();
    const direct = illustrated();
    direct.publisher.start();
    await direct.clock.advanceBy(0);
    expect(direct.ledger.item(1, 1)).toMatchObject({ status: 'published' });
    expect(fallbacks()).toEqual([]);

    const harness = illustrated();
    refuseFirstUpload(harness.app);
    harness.publisher.start();
    await harness.clock.advanceBy(0);
    expect(harness.ledger.item(1, 1)).toMatchObject({ status: 'published' });
    expect(fallbacks()).toEqual([
      {
        level: 'warn',
        showcaseId: harness.showcase.id,
        itemKey: keyOfPost(1),
        sha256: harness.frameId,
        errorType: 'ShowcaseApiError',
        errorStatus: 403,
      },
    ]);
  });

  it('touches the database only for work, a due retry and the idle look', async () => {
    const { ledger, clock, publisher } = await published();
    const settled = ledger.touches.length;
    await clock.advanceBy(29 * MINUTE);
    expect(ledger.touches.length).toBe(settled);
    await clock.advanceBy(6 * 60 * MINUTE);
    const looks = [...new Set(ledger.touches.slice(settled))];
    expect(looks.length).toBeGreaterThanOrEqual(11);
    expect(looks.length).toBeLessThanOrEqual(13);
    for (let i = 1; i < looks.length; i++)
      expect(looks[i]! - looks[i - 1]!).toBeGreaterThanOrEqual(30 * MINUTE);
    await publisher.stop();
  });

  it('looks at the database only for agent drafts while no showcase is set up or publishing is switched off', async () => {
    for (const setup of ['unconfigured', 'off'] as const) {
      const harness = publisherHarness();
      harness.ledger.addShowcase();
      harness.ledger.addPost(1);
      harness.ledger.analyze(1);
      if (setup === 'off') harness.settings.showcase_publishing = 'paused';
      else harness.app.configured = false;
      const started = harness.clock.now();
      harness.publisher.start();
      await harness.clock.advanceBy(3 * 60 * MINUTE);
      // One look for a draft to write and for when the next is due, at the start; none after.
      expect(harness.ledger.touches).toEqual([started, started]);
      expect(harness.ledger.item(1, 1)).toMatchObject({ status: 'pending', attempts: 0 });
      expect(harness.app.log).toEqual([]);
      expect(harness.publisher.stats().paused).toMatchObject({ reason: setup, until: null });
      // The setting changes: it starts at once.
      harness.settings.showcase_publishing = 'on';
      harness.app.configured = true;
      harness.publisher.resume();
      await harness.clock.advanceBy(0);
      expect(harness.ledger.item(1, 1)).toMatchObject({ status: 'published' });
    }
  });

  it('lets an agent draft a configuration while nothing can be published', async () => {
    for (const setup of ['unconfigured', 'off', 'unreachable'] as const) {
      const harness = publisherHarness();
      harness.ledger.addShowcase();
      if (setup === 'off') harness.settings.showcase_publishing = 'paused';
      else if (setup === 'unconfigured') harness.app.configured = false;
      else
        harness.app.before = () => {
          throw new ShowcaseUnreachableError('The showcase is unreachable');
        };
      harness.ledger.drafts.push(draft(7));
      harness.publisher.start();
      await harness.clock.advanceBy(0);
      expect(harness.drafted).toEqual([7]);
      expect(harness.publisher.stats()).toMatchObject({ drafted: 1, paused: { reason: setup } });
      // One queued during the pause is written when the publisher is told of it.
      harness.ledger.drafts.push(draft(8));
      harness.publisher.wake();
      await harness.clock.advanceBy(0);
      expect(harness.drafted).toEqual([7, 8]);
      expect(harness.publisher.stats()).toMatchObject({ drafted: 2, paused: { reason: setup } });
      expect(harness.app.tenants.size).toBe(0);
      await harness.publisher.stop();
    }
  });

  it('waits longer after every look that finds the public app still unreachable', async () => {
    const harness = publisherHarness();
    harness.ledger.addShowcase();
    harness.ledger.addPost(1);
    harness.ledger.analyze(1);
    let reachable = false;
    const asked: number[] = [];
    harness.app.before = (request) => {
      if (reachable || request.kind !== 'platform') return;
      asked.push(harness.clock.now());
      // A publisher that asks again without waiting would keep the clock from ever moving on.
      if (asked.length > 20) throw new Error('The publisher asks again and again without waiting');
      throw new ShowcaseUnreachableError('The showcase is unreachable');
    };
    harness.publisher.start();
    await harness.clock.advanceBy(3 * 60 * MINUTE);
    const waits = asked.slice(1).map((at, index) => at - asked[index]!);
    const [first, second, longest] = RETRY_DELAYS_MS;
    expect(waits).toEqual([first, second, longest, longest, longest, longest, longest]);
    const { paused } = harness.publisher.stats();
    expect(paused).toMatchObject({ reason: 'unreachable', until: asked.at(-1)! + longest! });
    expect(harness.ledger.item(1, 1)).toMatchObject({ status: 'pending', attempts: 0 });
    // Reachable again: the next look finds it, publishes, and the waits start over.
    reachable = true;
    await harness.clock.advanceBy(30 * MINUTE);
    expect(harness.publisher.stats().paused).toBeNull();
    expect(harness.ledger.item(1, 1)).toMatchObject({ status: 'published' });
    await harness.publisher.stop();
  });

  it('pauses as a whole on a contract it does not speak, without using up an item’s retries', async () => {
    const harness = publisherHarness();
    harness.ledger.addShowcase();
    harness.ledger.addPost(1);
    harness.ledger.analyze(1);
    harness.app.platformAnswer = { ...harness.app.platformAnswer, contract: { min: 2, max: 3 } };
    harness.publisher.start();
    await harness.clock.advanceBy(0);
    expect(harness.publisher.stats().paused).toMatchObject({ reason: 'contract' });
    expect(harness.publisher.stats().paused!.message).toMatch(/versions 2–3/);
    expect(kinds(harness.app.log)).toEqual(['platform']);
    expect(harness.ledger.item(1, 1)).toMatchObject({ status: 'pending', attempts: 0 });
    const touches = harness.ledger.touches.length;
    await harness.clock.advanceBy(29 * MINUTE);
    expect(harness.ledger.touches.length).toBe(touches);
    // The public app is deployed; the next look finds it and goes on.
    harness.app.platformAnswer = { ...harness.app.platformAnswer, contract: { min: 1, max: 2 } };
    await harness.clock.advanceBy(2 * MINUTE);
    expect(harness.publisher.stats().paused).toBeNull();
    expect(harness.ledger.item(1, 1)).toMatchObject({ status: 'published' });
  });

  it.each([
    ['unauthorized', () => new ShowcaseApiError(401, 'unauthorized', 'unauthorized: bad key'), 30],
    ['unreachable', () => new ShowcaseUnreachableError('The showcase is unreachable'), 1],
    [
      'quota',
      () => new HttpError(429, '429 {"error":{"code":"subscription_quota_exhausted"}}'),
      30,
    ],
  ] as const)(
    'pauses on %s and gives the item back untouched',
    async (reason, failure, minutes) => {
      const harness = publisherHarness();
      harness.ledger.addShowcase(reason === 'quota' ? { config: modelConfig(false) } : {});
      harness.ledger.addPost(1);
      harness.ledger.addPost(2);
      harness.ledger.analyze(1);
      harness.ledger.analyze(2);
      let failing = true;
      harness.llm.answers = [failure(), answer(true), answer(true)];
      harness.app.before = (request) => {
        if (failing && reason !== 'quota' && request.kind === 'putItem') throw failure();
      };
      harness.publisher.start();
      await harness.clock.advanceBy(0);
      expect(harness.publisher.stats().paused).toMatchObject({ reason });
      expect(
        harness.ledger.items.map((item) => [item.status, item.attempts, item.claimedAt]),
      ).toEqual([
        ['pending', 0, null],
        ['pending', 0, null],
      ]);
      expect(harness.publisher.stats().failed).toBe(0);
      const touches = harness.ledger.touches.length;
      await harness.clock.advanceBy(minutes * MINUTE - 1000);
      expect(harness.ledger.touches.length).toBe(touches);
      failing = false;
      await harness.clock.advanceBy(MINUTE);
      expect(harness.publisher.stats().paused).toBeNull();
      expect(harness.ledger.items.map((item) => item.status)).toEqual(['published', 'published']);
    },
  );

  it('retries a busy public app after the time it asked for, and gives up after the last retry', async () => {
    const harness = publisherHarness();
    harness.ledger.addShowcase();
    harness.ledger.addPost(1);
    harness.ledger.analyze(1);
    let busy = 1;
    harness.app.before = (request) => {
      if (request.kind === 'putItem' && busy-- > 0)
        throw new ShowcaseApiError(503, 'internal', 'internal: busy', 3 * MINUTE);
    };
    harness.publisher.start();
    await harness.clock.advanceBy(0);
    const item = harness.ledger.item(1, 1)!;
    expect(item).toMatchObject({ status: 'pending', attempts: 1 });
    expect(item.retryAt).toBe(harness.clock.now() + 3 * MINUTE);
    await harness.clock.advanceBy(3 * MINUTE + 2000);
    expect(item).toMatchObject({ status: 'published', attempts: 0, error: null });

    // An answer that will not change fails the item at once; what is public stays.
    harness.app.before = (request) => {
      if (request.kind === 'putItem')
        throw new ShowcaseApiError(400, 'invalid_request', 'invalid_request: no');
    };
    harness.ledger.analyze(1);
    await harness.settle();
    expect(item).toMatchObject({ status: 'failed', remoteRevision: 1 });
    expect(item.error).toMatch(/invalid_request/);
    expect(
      harness.app.itemOf(harness.ledger.showcases.get(1)!.tenantId, item.itemKey),
    ).toMatchObject({ revision: 1, deleted: false });
    harness.app.before = () => {};
    harness.ledger.retryFailed();
    await harness.settle();
    expect(item).toMatchObject({ status: 'published', remoteRevision: 2 });
  });

  it('moves above a revision the public app already holds', async () => {
    const { app, ledger, item, remote, showcase, settle } = await published();
    // The public app holds revision 2 with other content: a restored ledger, a second writer.
    app.items.set(`${showcase.tenantId}/${keyOfPost(1)}`, {
      revision: 2,
      deleted: false,
      payloadHash: 'f'.repeat(64),
      item: null,
    });
    ledger.analyze(1);
    await settle();
    expect(remote()).toMatchObject({ revision: 3, deleted: false });
    expect(item()).toMatchObject({ generation: 3, observedGeneration: 3, remoteRevision: 3 });
    // The same for the showcase itself.
    app.tenants.get(showcase.tenantId)!.revision = 9;
    ledger.setStatus(showcase, 'paused');
    await settle();
    expect(app.tenants.get(showcase.tenantId)).toMatchObject({ status: 'paused', revision: 10 });
    expect(showcase).toMatchObject({ configGeneration: 10, observedConfigGeneration: 10 });
    expect(app.violations).toEqual([]);
  });

  it('takes a paused showcase down, verifies it, and still withdraws while it is paused', async () => {
    const { app, ledger, item, remote, showcase, settle } = await published();
    ledger.addPost(2);
    ledger.analyze(2);
    await settle();
    app.log.length = 0;
    ledger.setStatus(showcase, 'paused');
    ledger.analyze(1);
    ledger.unpublish(ledger.item(showcase.id, 2)!);
    await settle();
    expect(app.tenants.get(showcase.tenantId)).toMatchObject({ status: 'paused' });
    expect(app.log.slice(0, 2)).toEqual([
      { kind: 'putTenant', tenantId: showcase.tenantId },
      { kind: 'publicStatus', url: 'https://sim.example/s/site1' },
    ]);
    // The withdrawal went through, the new version waits for the showcase to reopen.
    expect(app.itemOf(showcase.tenantId, keyOfPost(2))).toMatchObject({ deleted: true });
    expect(remote()).toMatchObject({ revision: 1 });
    expect(item()).toMatchObject({ generation: 2, observedGeneration: 1 });
    ledger.setStatus(showcase, 'live');
    await settle();
    expect(remote()).toMatchObject({ revision: 2 });
  });

  it('takes a site down that was reopened in the public app without a record of it here', async () => {
    const { app, ledger, showcase, publisher, settle } = await published();
    ledger.setStatus(showcase, 'paused');
    await settle();
    expect(showcase.pushed).toMatchObject({ status: 'paused', revision: 2 });
    expect(app.liveTenants()).toEqual([]);
    // Reopened, and paused again while that push is on its way: the public app opens the site,
    // and the ledger, changed under the push, keeps saying it last sent "paused".
    let racing = true;
    app.after = (request) => {
      if (!racing || request.kind !== 'putTenant') return;
      racing = false;
      expect(app.liveTenants()).toEqual([showcase.tenantId]);
      ledger.setStatus(showcase, 'paused');
      publisher.wake();
    };
    app.log.length = 0;
    ledger.setStatus(showcase, 'live');
    await settle();
    expect(racing).toBe(false);
    expect(app.tenants.get(showcase.tenantId)).toMatchObject({ status: 'paused', revision: 4 });
    expect(app.liveTenants()).toEqual([]);
    // Acknowledged only after readers were seen to get a 404.
    expect(app.log).toEqual([
      { kind: 'putTenant', tenantId: showcase.tenantId },
      { kind: 'putTenant', tenantId: showcase.tenantId },
      { kind: 'publicStatus', url: 'https://sim.example/s/site1' },
    ]);
    expect(showcase).toMatchObject({
      status: 'paused',
      configGeneration: 4,
      observedConfigGeneration: 4,
      pushed: { status: 'paused', revision: 4 },
    });
    expect(app.violations).toEqual([]);
  });

  it('takes a site down under the subdomain it has when its new one is refused', async () => {
    const { app, ledger, showcase, settle } = await published();
    const held = showcase.slug;
    app.tenants.set('00000000-0000-4000-8000-00000000aaaa', {
      slug: 'taken',
      status: 'draft',
      revision: 1,
      live: 0,
      preview: 0,
    });
    showcase.slug = 'taken';
    ledger.setStatus(showcase, 'paused');
    await settle();
    expect(app.tenants.get(showcase.tenantId)).toMatchObject({ slug: held, status: 'paused' });
    expect(app.liveTenants()).toEqual([]);
    expect(showcase).toMatchObject({
      syncError: 'slug_taken: taken is taken',
      pushed: { slug: held, status: 'paused' },
    });
    expect(showcase.observedConfigGeneration).toBe(showcase.configGeneration);
    expect(app.violations).toEqual([]);
  });

  it('records a refusal of the showcase itself and waits for a change', async () => {
    const harness = publisherHarness();
    const showcase = harness.ledger.addShowcase();
    harness.app.before = (request) => {
      if (request.kind === 'putTenant')
        throw new ShowcaseApiError(409, 'slug_taken', 'slug_taken: site1 is taken');
    };
    harness.publisher.start();
    await harness.clock.advanceBy(60 * MINUTE);
    expect(showcase).toMatchObject({
      syncError: 'slug_taken: site1 is taken',
      observedConfigGeneration: 1,
      pushed: null,
    });
    expect(harness.app.log.filter((request) => request.kind === 'putTenant')).toHaveLength(1);
    await expect(harness.publisher.syncNow(showcase.id)).resolves.toBeUndefined();
  });
});
