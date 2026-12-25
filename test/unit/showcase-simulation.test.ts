import { describe, expect, it } from 'vitest';
import { presetConfig } from '../../src/showcase/preset-config.js';
import { ShowcaseApiError, ShowcaseUnreachableError } from '../../src/showcase/showcase-client.js';
import { Rng } from '../support/prop.js';
import {
  type SimItem,
  type SimRequest,
  isDirty,
  keyOfPost,
  publisherHarness,
} from '../support/showcase-sim.js';

const MINUTE = 60_000;
const POSTS = 14;

/**
 * Drives the real publisher against the in-memory ledger and public app through a random history:
 * analyses, publications by hand, withdrawals, deleted posts, paused showcases and pushes an
 * operator waits for, while requests are lost before and after the public app applied them,
 * workers lose their claim or die after a write went through, and the ledger changes under a
 * request that is on its way (an entry's, or the showcase's own). Now and then the faults rest
 * and the showcases must come to agree with the public app as they are, a paused one down for
 * readers. In the end the faults stop, every showcase reopens and everything must come to rest in
 * agreement.
 */
async function simulate(seed: number) {
  const rng = new Rng(seed);
  const { clock, ledger, app, publisher } = publisherHarness({ concurrency: 2 });
  const trace: string[] = [];
  const note = (text: string) => trace.push(`t=${clock.now() % 100_000_000} ${text}`);

  // One showcase publishes what passes a rule by itself, the other only what is chosen by hand.
  const ruled = presetConfig('By rule');
  ruled.pipeline.publish.rules = { minChars: 100 };
  const showcases = [
    ledger.addShowcase({ config: ruled }),
    ledger.addShowcase({ autoPublish: false }),
  ];
  for (let id = 1; id <= POSTS; id++) ledger.addPost(id);
  const tenantOfKey = (tenantId: string) => showcases.find((s) => s.tenantId === tenantId)!;
  const rowOf = (request: { tenantId: string; key: string }) =>
    ledger.items.find(
      (item) =>
        item.showcaseId === tenantOfKey(request.tenantId).id && item.itemKey === request.key,
    );

  let chaos = true;
  /** A change to the ledger while a request for the same entry is under way. */
  const race = (request: SimRequest & { tenantId: string; key: string }) => {
    const row = rowOf(request);
    if (!row) return;
    const roll = rng.next();
    if (roll < 0.06) {
      note(`claim lost ${request.key}`);
      ledger.steal(row);
    } else if (roll < 0.12 && row.postId !== null) {
      note(`reanalyzed mid-push ${request.key}`);
      ledger.analyze(row.postId, rng.pick([50, 400]));
    } else if (roll < 0.17 && row.intent !== 'withhold') {
      note(`unpublished mid-push ${request.key}`);
      ledger.unpublish(row);
    } else if (roll < 0.2 && row.postId !== null) {
      note(`channel deleted mid-push ${request.key}`);
      ledger.deletePost(row.postId);
    }
    publisher.wake();
  };
  app.before = async (request) => {
    // Requests take time, so the two workers and the history interleave.
    await clock.sleep(rng.int(5, 3000));
    if (!chaos) return;
    if (request.kind === 'putItem' || request.kind === 'deleteItem') race(request);
    const roll = rng.next();
    if (roll < 0.04)
      throw new ShowcaseApiError(503, 'internal', 'internal: busy', rng.int(0, 90_000));
    if (roll < 0.06) throw new ShowcaseUnreachableError('connection refused');
    if (roll < 0.07) throw new ShowcaseApiError(401, 'unauthorized', 'unauthorized');
  };
  app.after = (request) => {
    if (!chaos) return;
    if (request.kind === 'putTenant') {
      const showcase = tenantOfKey(request.tenantId);
      const roll = rng.next();
      if (roll < 0.15) {
        // Paused or reopened while its push is on its way: the public app has what was sent, and
        // the ledger, changed under the push, keeps no record of it.
        const next = showcase.status === 'live' ? 'paused' : 'live';
        note(`showcase ${showcase.id} ${next} mid-push`);
        ledger.setStatus(showcase, next);
        publisher.wake();
      } else if (roll < 0.25) {
        note(`answer lost putTenant ${showcase.id}`);
        throw new ShowcaseApiError(502, 'http_502', 'bad gateway');
      }
      return;
    }
    if (request.kind !== 'putItem' && request.kind !== 'deleteItem') return;
    const roll = rng.next();
    if (roll < 0.06) {
      // The public app applied the write; its answer never arrives.
      note(`answer lost ${request.kind} ${request.key}@${request.revision}`);
      throw new ShowcaseApiError(502, 'http_502', 'bad gateway');
    }
    if (roll < 0.11) {
      // The process dies right after the write went through: nothing more is recorded.
      const row = rowOf(request);
      if (!row) return;
      note(`crash after ${request.kind} ${request.key}@${request.revision}`);
      ledger.kill(row);
      throw new Error('process died');
    }
  };

  /** (4) The public app has each showcase as the ledger says, and only a live one is open. */
  const expectTenantsAgree = () => {
    for (const showcase of showcases) {
      expect(showcase, `showcase ${showcase.id}`).toMatchObject({
        observedConfigGeneration: showcase.configGeneration,
        syncError: null,
        pushed: { slug: showcase.slug, status: showcase.status },
      });
      expect(app.tenants.get(showcase.tenantId), `showcase ${showcase.id}`).toMatchObject({
        slug: showcase.slug,
        status: showcase.status,
      });
    }
    expect(app.liveTenants().toSorted()).toEqual(
      showcases.filter((showcase) => showcase.status === 'live').map((s) => s.tenantId),
    );
  };
  const synced = () => showcases.every((s) => s.observedConfigGeneration === s.configGeneration);
  /**
   * The faults rest until every showcase is pushed as the history left it, paused ones included:
   * whatever is paused then must be down for readers.
   */
  const calm = async () => {
    chaos = false;
    for (let pass = 0; pass < 12 && !synced(); pass++) {
      publisher.resume();
      await clock.advanceBy(45 * MINUTE);
    }
    note(`calm ${showcases.map((showcase) => showcase.status).join(' ')}`);
    expectTenantsAgree();
    chaos = true;
  };

  const anyItem = (): SimItem | undefined =>
    ledger.items.length > 0 ? rng.pick(ledger.items) : undefined;
  publisher.start();
  for (let step = 0; step < 260; step++) {
    const roll = rng.next();
    const postId = rng.int(1, POSTS);
    if (roll < 0.4) {
      const chars = rng.pick([50, 400, 400]);
      note(`analyze ${postId} chars=${chars} marked=${ledger.analyze(postId, chars)}`);
    } else if (roll < 0.55) {
      if (ledger.posts.has(postId)) {
        const showcase = rng.pick(showcases);
        if (ledger.posts.get(postId)!.version === 0) ledger.analyze(postId);
        note(`publish ${postId} on ${showcase.id}`);
        ledger.publish(showcase.id, postId);
      }
    } else if (roll < 0.62) {
      const item = anyItem();
      if (item && item.intent !== 'withhold') {
        note(`unpublish ${item.itemKey}`);
        ledger.unpublish(item);
      }
    } else if (roll < 0.75) {
      const item = anyItem();
      if (item && item.postId !== null) {
        note(`override ${item.itemKey}`);
        ledger.setOverrides(item, { title: `Title ${step}`, featured: rng.bool() });
      }
    } else if (roll < 0.77) {
      if (ledger.posts.size > 3) {
        note(`delete post ${postId}`);
        ledger.deletePost(postId);
      }
    } else if (roll < 0.84) {
      const showcase = rng.pick(showcases);
      const next = showcase.status === 'live' ? 'paused' : 'live';
      note(`showcase ${showcase.id} ${next}`);
      ledger.setStatus(showcase, next);
      // Half the time an operator's own push (a preview) goes out beside the publisher's round:
      // two pushes of one generation, of which either may fail after the other was recorded.
      if (rng.bool()) void publisher.syncNow(showcase.id).catch(() => {});
    } else if (roll < 0.9) {
      // The same at any other moment, when there may be nothing to push at all.
      const showcase = rng.pick(showcases);
      note(`push now ${showcase.id}`);
      void publisher.syncNow(showcase.id).catch(() => {});
    }
    // Every change to the ledger ends with the hint, as in the app.
    publisher.wake();
    await clock.advanceBy(rng.pick([0, 200, 5000, 60_000, 4 * MINUTE]));
    // (1) Whatever happens, no revision the public app holds ever goes down.
    expect(app.violations).toEqual([]);
    if (step % 20 === 19) await calm();
  }

  // The faults stop, everything reopens, and what failed is retried until nothing is left to do.
  chaos = false;
  for (const showcase of showcases)
    if (showcase.status !== 'live') ledger.setStatus(showcase, 'live');
  for (let pass = 0; pass < 12; pass++) {
    ledger.retryFailed();
    publisher.resume();
    await clock.advanceBy(45 * MINUTE);
    if (synced() && ledger.items.every((item) => !isDirty(item) && item.status !== 'failed')) break;
  }
  await publisher.stop();
  expectTenantsAgree();
  return { trace, ledger, app, showcases };
}

describe('showcase publishing under random faults and races', () => {
  const seeds = [1, 2, 3, 0xc0ffee, 0xdeadbeef, 20261224, Number(process.env.SIM_SEED ?? 7)];

  it.each(seeds)('comes to rest in agreement with the public app (seed %i)', async (seed) => {
    const { ledger, app, showcases, trace } = await simulate(seed);
    expect(trace.length).toBeGreaterThan(100);
    // (1) The revision the public app holds of an entry never decreased.
    expect(app.violations).toEqual([]);
    for (const item of ledger.items) {
      // (2) At rest the publisher has caught up with every row.
      expect(item.observedGeneration, `row ${item.itemKey}`).toBe(item.generation);
      expect(item).toMatchObject({ claimedAt: null, retryAt: null, error: null });
      expect(item.status).not.toBe('failed');
      expect(item.postId).not.toBeNull();
    }
    for (const showcase of showcases) {
      const rows = ledger.items.filter((item) => item.showcaseId === showcase.id);
      // (3) Nothing is live whose desired state is withdrawn: what readers can open is exactly
      // what the ledger says is published, and none of it is withheld.
      const published = rows.filter((item) => item.remoteRevision !== null);
      expect(app.liveKeys(showcase.tenantId).toSorted()).toEqual(
        published.map((item) => item.itemKey).toSorted(),
      );
      for (const item of rows) {
        const remote = app.itemOf(showcase.tenantId, item.itemKey);
        const post = ledger.posts.get(item.postId!)!;
        const wanted =
          item.intent === 'publish' ||
          (item.intent === 'auto' && showcase.id === 1 && post.chars >= 100);
        expect(item.remoteRevision !== null, `row ${item.itemKey} live`).toBe(wanted);
        if (item.remoteRevision === null) {
          expect(remote?.deleted ?? true).toBe(true);
          expect(['withdrawn', 'skipped']).toContain(item.status);
        } else {
          // The public app holds the version the ledger recorded, and it is the newest analysis.
          expect(remote).toMatchObject({
            revision: item.remoteRevision,
            payloadHash: item.publishedHash,
            deleted: false,
          });
          expect(item.status).toBe('published');
          expect(remote!.item!.searchText).toContain(`Analysis ${post.version} of post ${post.id}`);
        }
      }
      // Entries of deleted posts are gone from the ledger and from the site.
      for (let id = 1; id <= POSTS; id++) {
        if (ledger.posts.has(id)) continue;
        expect(app.itemOf(showcase.tenantId, keyOfPost(id))?.deleted ?? true).toBe(true);
      }
    }
  });

  it('replays the same history from the same seed', async () => {
    const first = await simulate(0xfeed);
    const second = await simulate(0xfeed);
    expect(second.trace).toEqual(first.trace);
    expect(second.ledger.items).toEqual(first.ledger.items);
  });
});
