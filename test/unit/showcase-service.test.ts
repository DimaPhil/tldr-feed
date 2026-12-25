import { describe, expect, it, vi } from 'vitest';
import type { ShowcaseRepo } from '../../src/db/showcase-repo.js';
import type { Showcase } from '../../src/domain/showcase.js';
import { UserError } from '../../src/lib/errors.js';
import { ShowcaseService, type ShowcaseServiceDeps } from '../../src/showcase/showcase-service.js';

const TENANT = '00000000-0000-4000-8000-000000000001';

const stored = (siteUrl: string | null): Showcase => ({
  id: 1,
  tenantId: TENANT,
  slug: 'notes',
  status: 'draft',
  autoPublish: false,
  autoSince: null,
  liveRevision: null,
  previewRevision: 1,
  configGeneration: 1,
  observedConfigGeneration: 1,
  pushedRevision: 1,
  siteUrl,
  syncError: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
});

/**
 * A service whose public app answers a preview request with `link`. `siteUrls`: the showcase's
 * public address at each read of it, the last one from then on.
 */
function previewing(link: string, ...siteUrls: (string | null)[]) {
  const calls: string[] = [];
  let reads = 0;
  const get = async () => stored(siteUrls[Math.min(reads++, siteUrls.length - 1)] ?? null);
  const service = new ShowcaseService({
    repo: { get } as unknown as ShowcaseRepo,
    client: {
      previewLink: async (tenantId: string) => {
        calls.push(`link ${tenantId}`);
        return { url: link, expiresAt: '2026-12-26T00:00:00.000Z' };
      },
    } as unknown as ShowcaseServiceDeps['client'],
    publisher: {
      wake: vi.fn(),
      resume: vi.fn(),
      stats: vi.fn(),
      syncNow: async (id: number) => {
        calls.push(`push ${id}`);
      },
    },
    images: { add: async () => null },
    llms: { get: () => ({}) as never },
  });
  return { service, calls };
}

describe('ShowcaseService.previewLink', () => {
  const PATH_SITE = 'https://pub.example/s/notes';
  const HOST_SITE = 'https://notes.pub.example/';

  it.each([
    ['its site under a shared host', PATH_SITE, 'https://pub.example/s/notes/?preview=tok'],
    ['the same without the slash', PATH_SITE, 'https://pub.example/s/notes?preview=tok'],
    ['a page below it', `${PATH_SITE}/`, 'https://pub.example/s/notes/p/a-post?preview=tok'],
    ['its own host', HOST_SITE, 'https://notes.pub.example/?preview=tok'],
    ['any page of its own host', HOST_SITE, 'https://notes.pub.example/p/a-post?preview=tok'],
  ])('hands out a link to %s', async (_what, siteUrl, link) => {
    const { service, calls } = previewing(link, siteUrl);
    expect(await service.previewLink(1)).toEqual({
      url: link,
      expiresAt: '2026-12-26T00:00:00.000Z',
    });
    // The draft is pushed before the link is asked for.
    expect(calls).toEqual(['push 1', `link ${TENANT}`]);
  });

  it.each([
    ['another host', PATH_SITE, 'https://evil.example/s/notes/?preview=tok'],
    ['a host that only starts alike', PATH_SITE, 'https://pub.example.evil.test/s/notes/'],
    ['its host as a user name', PATH_SITE, 'https://pub.example@evil.example/s/notes/'],
    ['another port', PATH_SITE, 'https://pub.example:8443/s/notes/?preview=tok'],
    ['plain http', PATH_SITE, 'http://pub.example/s/notes/?preview=tok'],
    ['another showcase of the host', PATH_SITE, 'https://pub.example/s/other/?preview=tok'],
    ['a showcase whose name starts alike', PATH_SITE, 'https://pub.example/s/notes-2/?preview=x'],
    ['a way out of its path', PATH_SITE, 'https://pub.example/s/notes/../other/?preview=tok'],
    ['the host itself', PATH_SITE, 'https://pub.example/?preview=tok'],
    ['another subdomain', HOST_SITE, 'https://other.pub.example/?preview=tok'],
    ['a script', HOST_SITE, 'javascript:alert(document.cookie)'],
    ['no URL at all', HOST_SITE, '/s/notes/?preview=tok'],
    ['a showcase without a public address', null, 'https://pub.example/s/notes/?preview=tok'],
    ['a script from a site that is one', 'javascript:void(0)', 'javascript:alert(1)'],
  ])('refuses a link to %s', async (_what, siteUrl, link) => {
    const { service } = previewing(link, siteUrl);
    const refusal = await service.previewLink(1).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(UserError);
    expect((refusal as Error).message).toMatch(/not on its own site/);
  });

  it('goes by the address the push that came before the link reported', async () => {
    const link = 'https://pub.example/s/notes/?preview=tok';
    // Never pushed before: the first push tells the address.
    expect(await previewing(link, null, PATH_SITE).service.previewLink(1)).toMatchObject({
      url: link,
    });
    // Moved by that push: a link to where it was is not handed out.
    await expect(
      previewing(link, PATH_SITE, 'https://pub.example/s/moved').service.previewLink(1),
    ).rejects.toThrow(UserError);
  });
});
