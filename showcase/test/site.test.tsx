import {
  CONTRACT_RANGE,
  type ShowcaseItemV1,
  type SiteConfig,
  THEME_PRESETS,
  entryPath,
} from '@tldr-feed/showcase-contract';
import { CONTRACT_FIXTURES } from '@tldr-feed/showcase-contract/fixtures';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '@/db/client';
import { mediaBaseUrl } from '@/env';
import { mintPreviewToken } from '@/preview/token';
import { cardOfItem } from '@/site/card';
import type { SiteContext } from '@/site/context';
import { feedXml, indexJson, robotsTxt, searchJson, sitemapXml } from '@/site/files';
import { timestampHref } from '@/site/format';
import {
  itemByKey,
  listCards,
  searchCards,
  searchQueryOf,
  siteConfigOf,
  sitemapEntries,
  tenantBySlug,
} from '@/site/queries';
import { themeCss } from '@/site/theme';
import { NotFoundView, SiteDocument } from '@/site/views/document';
import { HomeView } from '@/site/views/home';
import { ItemView, layoutOf } from '@/site/views/item';
import { imageUrl } from '@/site/views/shared';
import { TrackView } from '@/site/views/track';
import { closeTestDb, testDb } from './support/db';
import {
  type Harness,
  PNG,
  cookbookSite,
  editorialSite,
  fixtures,
  harness,
  plainItem,
  pngRef,
  sha256,
} from './support/ingest';

// The cached reads of the app, without the cache: the same queries, straight from the test database.
const live = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/site/data', async () => {
  const queries = await import('@/site/queries');
  return {
    loadTenant: (slug: string) => queries.tenantBySlug(live.db as Db, slug),
    loadSite: (id: string, channel: 'live' | 'preview') =>
      queries.siteConfigOf(live.db as Db, id, channel),
  };
});
const { liveContext, previewContext } = await import('@/site/context');

let db: Db;
let h: Harness;
const env = { ...process.env };

beforeEach(async () => {
  db = await testDb();
  live.db = db;
  h = harness(db);
  process.env.PLATFORM_DOMAIN = 'example.test';
  process.env.MEDIA_PUBLIC_URL = 'https://media.example.test';
  process.env.PREVIEW_SIGNING_SECRET = 'test-preview-secret';
});
afterEach(() => {
  process.env = { ...env };
});
afterAll(closeTestDb);

const academySite: SiteConfig = {
  ...editorialSite,
  name: 'Momentum',
  archetype: { id: 'academy', version: 1 },
  home: [{ type: 'hero' }, { type: 'trackGrid' }, { type: 'latest', limit: 6 }],
};

const context = (site: SiteConfig, patch: Partial<SiteContext> = {}): SiteContext => ({
  tenantId: '11111111-1111-4111-8111-111111111111',
  slug: 'cooking',
  site,
  origin: 'https://cooking.example.test',
  base: '',
  mediaBase: 'https://media.example.test',
  preview: false,
  ...patch,
});

const html = (node: ReactNode) => renderToStaticMarkup(node);
const page = (ctx: SiteContext, node: ReactNode) =>
  html(<SiteDocument ctx={ctx}>{node}</SiteDocument>);

describe('tenant isolation', () => {
  it('keeps two showcases with the same entry and the same image apart everywhere', async () => {
    const a = await h.tenant('alpha', 'live', { ...editorialSite, name: 'Alpha site' });
    const b = await h.tenant('bravo', 'live', { ...cookbookSite, name: 'Bravo site' });
    await h.upload(a, PNG);
    await h.upload(b, PNG);
    const shared = { key: 'abcdefabcdefabcd', slug: 'same-slug', cover: pngRef() };
    await h.putItem(
      a,
      plainItem({ ...shared, title: 'Alpha secret', searchText: 'aardvark only' }),
    );
    await h.putItem(b, plainItem({ ...shared, title: 'Bravo secret', searchText: 'zebra only' }));

    // The same key and slug resolve to each showcase's own entry.
    expect((await itemByKey(db, a, shared.key))?.title).toBe('Alpha secret');
    expect((await itemByKey(db, b, shared.key))?.title).toBe('Bravo secret');
    expect((await listCards(db, a)).cards.map((card) => card.title)).toEqual(['Alpha secret']);
    expect((await listCards(db, b)).cards.map((card) => card.title)).toEqual(['Bravo secret']);
    expect((await sitemapEntries(db, a)).length).toBe(1);

    // Search never crosses over, whichever words are asked for.
    expect((await searchCards(db, a, 'zebra')).length).toBe(0);
    expect((await searchCards(db, b, 'aardvark')).length).toBe(0);
    expect((await searchCards(db, a, 'secret')).map((card) => card.title)).toEqual([
      'Alpha secret',
    ]);
    expect((await searchCards(db, b, 'secret zeb')).map((card) => card.title)).toEqual([
      'Bravo secret',
    ]);

    // Config and host lookup.
    expect((await siteConfigOf(db, a, 'live'))?.name).toBe('Alpha site');
    expect((await siteConfigOf(db, b, 'preview'))?.name).toBe('Bravo site');
    expect((await tenantBySlug(db, 'alpha'))?.id).toBe(a);
    expect(await tenantBySlug(db, 'charlie')).toBeNull();

    // Pages, the index and the feed of one show nothing of the other.
    const ctxA = (await liveContext('alpha'))!;
    const ctxB = (await liveContext('bravo'))!;
    expect(ctxA.tenantId).toBe(a);
    for (const [ctx, mine, theirs] of [
      [ctxA, 'Alpha', 'Bravo'],
      [ctxB, 'Bravo', 'Alpha'],
    ] as const) {
      const list = await listCards(db, ctx.tenantId);
      const item = (await itemByKey(db, ctx.tenantId, shared.key))!;
      const output = [
        page(ctx, <HomeView ctx={ctx} cards={list.cards} total={list.total} />),
        page(ctx, <ItemView ctx={ctx} item={item} />),
        await indexJson(ctx, list).text(),
        await feedXml(ctx, list.cards).text(),
        await sitemapXml(ctx, await sitemapEntries(db, ctx.tenantId)).text(),
      ].join('\n');
      expect(output).toContain(`${mine} secret`);
      expect(output).not.toContain(theirs);
      expect(output).not.toContain(ctx === ctxA ? b : a);
    }

    // Equal bytes are two objects, and withdrawing in one showcase deletes only its own.
    const name = `${sha256(PNG)}.png`;
    expect([...h.assets.objects.keys()].toSorted()).toEqual(
      [`${a}/${name}`, `${b}/${name}`].toSorted(),
    );
    await h.call((r) => h.api.deleteItem(r, { tenantId: a, itemKey: shared.key }), {
      method: 'DELETE',
      path: '/v1/x?revision=2',
    });
    expect([...h.assets.objects.keys()]).toEqual([`${b}/${name}`]);
    expect(await itemByKey(db, a, shared.key)).toBeNull();
    expect((await itemByKey(db, b, shared.key))?.title).toBe('Bravo secret');
    expect(imageUrl(ctxB, pngRef())).toBe(`https://media.example.test/${b}/${name}`);
  });
});

const token = (tenantId: string, ms = 60_000) =>
  mintPreviewToken('test-preview-secret', tenantId, new Date(Date.now() + ms));

describe('who may see a showcase', () => {
  it('serves only a live showcase to the public', async () => {
    for (const status of ['draft', 'paused', 'archived']) {
      await h.tenant(`site-${status}`, status);
      expect(await liveContext(`site-${status}`), status).toBeNull();
    }
    await h.tenant('site-live');
    expect((await liveContext('site-live'))?.site.name).toBe(editorialSite.name);
    expect(await liveContext('nobody')).toBeNull();
  });

  it('answers 404 after a pause, an archive and a delete', async () => {
    const tenantId = await h.tenant('cooking');
    const put = (status: string, revision: number) =>
      h.call((r) => h.api.putTenant(r, { tenantId }), {
        body: { slug: 'cooking', status, revision },
      });
    expect(await liveContext('cooking')).not.toBeNull();
    await put('paused', 2);
    expect(await liveContext('cooking')).toBeNull();
    await put('live', 3);
    expect(await liveContext('cooking')).not.toBeNull();
    await put('archived', 4);
    expect(await liveContext('cooking')).toBeNull();
    await put('live', 5);
    await h.call((r) => h.api.deleteTenant(r, { tenantId }), {
      method: 'DELETE',
      path: '/v1/x?revision=6',
    });
    expect(await liveContext('cooking')).toBeNull();
    expect(await previewContext('cooking', token(tenantId))).toBeNull();
  });

  it('shows a draft and the preview config only to a token minted for that showcase', async () => {
    const draft = await h.tenant('drafted', 'draft');
    const other = await h.tenant('other', 'draft');
    await h.call((r) => h.api.putConfig(r, { tenantId: draft }), {
      body: { revision: 1, channel: 'preview', site: { ...editorialSite, name: 'Next look' } },
    });

    const seen = await previewContext('drafted', token(draft));
    expect(seen).toMatchObject({ preview: true, tenantId: draft });
    expect(seen?.site.name).toBe('Next look');
    // Without a preview config, a preview shows the live one.
    expect((await previewContext('other', token(other)))?.site.name).toBe(editorialSite.name);

    for (const [name, value] of [
      ['no token', undefined],
      ['another showcase’s token', token(other)],
      ['an expired token', token(draft, -1000)],
      ['a tampered token', `${token(draft)}x`],
      [
        'a token signed with another secret',
        mintPreviewToken('nope', draft, new Date(Date.now() + 60_000)),
      ],
    ] as const)
      expect(await previewContext('drafted', value), name).toBeNull();

    // On a live showcase a foreign token is as good as none: the public site, without the banner.
    const liveId = await h.tenant('published');
    expect(await previewContext('published', token(other))).toMatchObject({ preview: false });
    expect(await previewContext('published', token(liveId))).toMatchObject({ preview: true });
    for (const status of ['paused', 'archived']) {
      const id = await h.tenant(`site-${status}`, status);
      expect(await previewContext(`site-${status}`, token(id)), status).toBeNull();
    }
  });

  it('gives the showcase its address in each routing mode', async () => {
    await h.tenant('cooking');
    expect(await liveContext('cooking')).toMatchObject({
      origin: 'https://cooking.example.test',
      base: '',
    });
    process.env.PLATFORM_DOMAIN = 'my-app.vercel.app';
    expect(await liveContext('cooking')).toMatchObject({
      origin: 'https://my-app.vercel.app',
      base: '/s/cooking',
    });
    delete process.env.PLATFORM_DOMAIN;
    process.env.VERCEL_PROJECT_PRODUCTION_URL = 'project.vercel.app';
    expect(await liveContext('cooking')).toMatchObject({
      origin: 'https://project.vercel.app',
      base: '/s/cooking',
    });
  });
});

describe('rendering', () => {
  const sites: Record<string, SiteConfig> = {
    editorial: editorialSite,
    cookbook: cookbookSite,
    academy: academySite,
  };

  // Contract skew, second half: what the handlers accepted is what the pages are built from.
  for (let version = CONTRACT_RANGE.min; version <= CONTRACT_RANGE.max; version++) {
    it(`renders every recorded entry of contract version ${version} under every archetype`, async () => {
      const recorded = CONTRACT_FIXTURES[version]!;
      for (const [archetype, site] of Object.entries(sites)) {
        const tenantId = await h.tenant(`v${version}-${archetype}`, 'live', site);
        for (const item of Object.values(recorded.items)) {
          const refs = [item.cover, ...item.body.sections.map((section) => section.figure)];
          for (const ref of refs)
            if (ref) await h.assets.put(tenantId, `${ref.sha256}.${ref.ext}`, PNG, 'image/png');
          expect((await h.putItem(tenantId, item)).status).toBe(200);
        }
        const ctx = (await liveContext(`v${version}-${archetype}`))!;
        const list = await listCards(db, tenantId);
        expect(list.total).toBe(Object.keys(recorded.items).length);
        const home = page(ctx, <HomeView ctx={ctx} cards={list.cards} total={list.total} />);
        expect(home).toContain(`data-archetype="${archetype}"`);
        for (const track of site.tracks) {
          const cards = list.cards.filter((card) => card.trackId === track.id);
          expect(html(<TrackView ctx={ctx} track={track} cards={cards} />)).toContain(track.title);
        }
        for (const recordedItem of Object.values(recorded.items)) {
          const item = (await itemByKey(db, tenantId, recordedItem.key))!;
          const detail = html(<ItemView ctx={ctx} item={item} />);
          const expected = recordedItem.extraction?.archetype === archetype ? archetype : 'plain';
          expect(detail, `${archetype}/${item.key}`).toContain(`data-layout="${expected}"`);
          expect(detail).toContain(`<h1>${item.title}</h1>`);
        }
      }
    });
  }

  it('renders an editorial article: cover, sections, inline code, takeaways, timestamps', () => {
    const ctx = context(editorialSite);
    const item = fixtures.items.editorial!;
    const out = html(<ItemView ctx={ctx} item={item} />);
    expect(layoutOf(item, 'editorial')).toBe('plain');
    expect(out).toContain(
      `<img src="https://media.example.test/${ctx.tenantId}/${'a'.repeat(64)}.webp" width="1280" height="720" alt="The bench" loading="eager"`,
    );
    expect(out).toContain('Plans are drawn with </span><code>pencil</code><span> first.');
    expect(out).toContain('href="https://www.youtube.com/watch?v=abc123&amp;t=12s"');
    // The second video of the post is not the one the link leads into: a label, not a link.
    expect(out).toContain('<span class="ts">Video 2 · 10:00</span>');
    expect(out).toContain('Draw before cutting.');
    expect(out).toContain('From Workshop');
    expect(out).toContain('<a href="/t/notes">Notes</a>');

    const note = html(<ItemView ctx={ctx} item={fixtures.items.note!} />);
    expect(note).toContain('data-layout="editorial"');
    expect(note).toContain('1 min read');
    // Only public YouTube links are allowed on this site, so the blog's address is not shown.
    expect(note).not.toContain('https://example.com/post');
  });

  it('renders a recipe: scaler, checklist, steps, stated and estimated nutrition apart', () => {
    const ctx = context({
      ...cookbookSite,
      item: { sourceLinks: 'all', timestamps: true, attribution: true },
    });
    const base = fixtures.items.cookbook!;
    const data = base.extraction!.archetype === 'cookbook' ? base.extraction!.data : null;
    const item: ShowcaseItemV1 = {
      ...base,
      source: { ...base.source, videoUrl: 'https://video.example.com/watch/1' },
      extraction: {
        archetype: 'cookbook',
        version: 1,
        data: {
          ...data!,
          estimatedMacros: {
            basis: 'per_serving',
            calories: 310,
            proteinG: null,
            carbsG: 17,
            fatG: 9,
          },
        },
      },
    };
    const out = html(<ItemView ctx={ctx} item={item} />);
    expect(out).toContain('data-layout="cookbook"');
    expect(out).toContain('aria-label="Меньше порций"');
    expect(out).toContain('<output aria-live="polite">Порции: 2</output>');
    expect(out).toContain(
      '<input type="checkbox"/><span class="ingredient-name">Творог</span><span class="ingredient-amount">400 г</span>',
    );
    // An ingredient without an amount shows none, and certainly not a zero.
    expect(out).toContain(
      '<span class="ingredient-name">Сметана</span><span class="ingredient-note">по вкусу</span>',
    );
    expect(out).toContain('href="https://video.example.com/watch/1#t=15"');
    expect(out).toMatch(
      /<div class="macros"><p class="macros-title"><span class="macros-kind">По данным источника<\/span><span class="macros-basis">на порцию<\/span>/,
    );
    expect(out).toContain('<dt>Белок</dt><dd>34 г</dd>');
    // The source does not state fat: it reads "not stated", never "0 г".
    expect(out).toContain('<dt>Жиры</dt><dd data-unknown="true">не указано</dd>');
    expect(out).toMatch(
      /<div class="macros" data-estimated="true">.*<span class="macros-kind">Оценка<\/span>/,
    );
    expect(out).toContain('<dt>Калории</dt><dd>≈ 310 ккал</dd>');
    expect(out).toContain('<dt>Белок</dt><dd data-unknown="true">не указано</dd>');
    expect(out).not.toMatch(/>0 (г|ккал)</);
    expect(out).toContain('Рассчитано по ингредиентам');

    const card = html(<HomeView ctx={ctx} cards={[cardOfItem(item)]} total={1} />);
    expect(card).toContain('<li data-fact="meal">Завтрак</li><li data-fact="time">20 мин</li>');
    expect(card).toContain('data-tip="на порцию">34 г белок</li>');
    expect(card).toContain(
      '<select><option value="" selected="">Все</option><option value="breakfast">Завтрак</option>',
    );
  });

  it('renders an academy lesson and its three views', () => {
    const ctx = context(academySite);
    const lesson = fixtures.items.academy!;
    const out = html(<ItemView ctx={ctx} item={lesson} />);
    expect(out).toContain('data-layout="academy"');
    for (const text of [
      'Beginner',
      'Risk',
      'Order types',
      'Size a position from a stop distance',
      'The amount risked on one trade.',
    ])
      expect(out).toContain(text);
    expect(out).toContain('<span>The rule</span><span class="ts">Video 1 · 0:30</span>');

    const research = cardOfItem({
      ...lesson,
      key: 'bbbbbbbbbbbbbbbb',
      title: 'A dated analysis',
      extraction: {
        archetype: 'academy',
        version: 1,
        data: { ...(lesson.extraction!.data as object), lane: 'research', module: null } as never,
      },
    });
    const second = cardOfItem({
      ...lesson,
      key: 'cccccccccccccccc',
      title: 'Order types',
      extraction: {
        archetype: 'academy',
        version: 1,
        data: { ...(lesson.extraction!.data as object), order: 1 } as never,
      },
    });
    const home = html(
      <HomeView ctx={ctx} cards={[cardOfItem(lesson), research, second]} total={3} />,
    );
    expect(home).toMatch(/role="tab"[^>]*>Learn<\/button>.*>Research<\/button>.*>Recent<\/button>/);
    // The module lists its lessons in their stated order, numbered.
    expect(home).toMatch(
      /<h4>Risk<\/h4><ol><li>.*<span class="card-number">1<\/span>.*Order types.*<span class="card-number">2<\/span>.*Risk per trade/,
    );
    expect(home).toMatch(/<div role="tabpanel"[^>]*hidden="">.*A dated analysis/);
  });

  it('falls back to a plain article when the entry has no data or another archetype’s', () => {
    const recipe = fixtures.items.cookbook!;
    const onEditorial = html(<ItemView ctx={context(editorialSite)} item={recipe} />);
    expect(onEditorial).toContain('data-layout="plain"');
    expect(onEditorial).not.toContain('class="ingredients"');
    expect(onEditorial).toContain('Смешать и обжарить.');
    const bare = html(<ItemView ctx={context(cookbookSite)} item={plainItem()} />);
    expect(bare).toContain('data-layout="plain"');
    expect(bare).toContain('Then the wood is chosen.');
    // A card of another archetype shows no facts that are not its site's.
    const card = html(
      <HomeView ctx={context(editorialSite)} cards={[cardOfItem(recipe)]} total={1} />,
    );
    expect(card).not.toContain('data-fact="protein"');
  });

  it('shows stored text as text: nothing a showcase or an entry says becomes markup', () => {
    const attack = '<script>alert(1)</script>"><img src=x onerror=alert(2)>';
    const base = plainItem();
    const item: ShowcaseItemV1 = {
      ...base,
      title: `T ${attack}`,
      dek: `D ${attack}`,
      tags: [`G ${attack}`.slice(0, 40)],
      source: { ...base.source, channelTitle: `C ${attack}` },
      cover: { ...pngRef(), alt: `A ${attack}`, caption: `K ${attack}` },
      body: {
        sections: [{ heading: `H ${attack}`, paragraphs: [`P ${attack} \`code ${attack}\``] }],
        takeaways: [{ label: `L ${attack}`, text: `X ${attack}` }],
      },
      extraction: {
        archetype: 'cookbook',
        version: 1,
        data: {
          mealType: null,
          servings: null,
          prepMinutes: null,
          cookMinutes: null,
          ingredients: [
            { group: `R ${attack}`, name: `N ${attack}`, quantity: 1, unit: '<b>', note: attack },
          ],
          steps: [{ text: `S ${attack}` }],
          sourceMacros: null,
          estimatedMacros: null,
          tips: [`I ${attack}`],
          notes: [],
        },
      },
    };
    const site: SiteConfig = {
      ...cookbookSite,
      name: `Site ${attack}`.slice(0, 80),
      tagline: `Tag ${attack}`,
      about: `About ${attack}`,
      home: [
        { type: 'hero' },
        { type: 'trackGrid' },
        { type: 'latest', limit: 3 },
        { type: 'about' },
      ],
      tracks: [
        {
          id: 'mains',
          slug: 'mains',
          title: `Track ${attack}`.slice(0, 80),
          description: attack,
          order: 0,
        },
      ],
    };
    const ctx = context(site);
    const out = [
      page(ctx, <ItemView ctx={ctx} item={{ ...item, trackId: 'mains' }} />),
      page(
        ctx,
        <HomeView ctx={ctx} cards={[cardOfItem({ ...item, trackId: 'mains' })]} total={1} />,
      ),
      html(<TrackView ctx={ctx} track={site.tracks[0]!} cards={[cardOfItem(item)]} />),
    ].join('\n');
    expect(out).not.toContain('<script>alert');
    expect(out).not.toContain('<img src=x');
    expect(out).not.toMatch(/onerror=alert\(2\)>/);
    expect(out).toContain(
      'T &lt;script&gt;alert(1)&lt;/script&gt;&quot;&gt;&lt;img src=x onerror=alert(2)&gt;',
    );
    expect(out).toContain('<code>code &lt;script&gt;');
    expect(out).toContain('alt="A &lt;script&gt;');
    // The only <script> or <style> a page has is its own: here, the theme's custom properties.
    expect(out.match(/<script/g)).toBeNull();
    expect(out.match(/<style>[^<]*<\/style>/g)?.length).toBe(2);
  });

  it('writes a theme as custom properties and nothing else', () => {
    const css = themeCss(editorialSite.theme);
    expect(css).toMatch(
      /^:root\{color-scheme:light dark;(--[a-z-]+:#[0-9a-f]{6};){7}\}@media \(prefers-color-scheme:dark\)\{:root\{(--[a-z-]+:#[0-9a-f]{6};){7}\}\}$/,
    );
    expect(themeCss({ ...editorialSite.theme, dark: undefined })).not.toContain('@media');
    const hostile = { ...THEME_PRESETS.paper.color, bg: '#fff;}body{display:none}' };
    expect(themeCss({ ...editorialSite.theme, color: hostile, dark: undefined })).not.toContain(
      'display',
    );

    const doc = page(context(cookbookSite, { preview: true }), <p>x</p>);
    expect(doc).toContain(
      '<html lang="ru" data-archetype="cookbook" data-radius="lg" data-density="compact">',
    );
    expect(doc).toContain('--font-heading:&quot;Playfair Display Variable&quot;');
    expect(doc).toContain('class="preview-banner"');
    expect(page(context(cookbookSite), <p>x</p>)).not.toContain('preview-banner');
    expect(html(<NotFoundView />)).toContain('Страница не найдена');
  });

  it('links to the source and into the video only as the showcase allows', () => {
    const item = fixtures.items.editorial!;
    const out = (settings: SiteConfig['item']) =>
      html(<ItemView ctx={context({ ...editorialSite, item: settings })} item={item} />);
    const all = out({ sourceLinks: 'all', timestamps: true, attribution: true });
    expect(all).toContain('rel="noopener noreferrer"');
    expect(all).toContain('>Source: Workshop</a>');
    const none = out({ sourceLinks: 'none', timestamps: true, attribution: false });
    expect(none).not.toContain('youtube.com');
    expect(none).not.toContain('Workshop');
    expect(none).toContain('<span class="ts">0:00</span>');
    expect(none).toContain('class="ts">Video 2 · 10:00</span>');
    expect(out({ sourceLinks: 'all', timestamps: false, attribution: true })).not.toContain(
      'class="ts"',
    );

    const video = { source: { videoUrl: 'https://vimeo.com/1' } };
    const yt = { source: { videoUrl: 'https://youtu.be/abc' } };
    const on = { sourceLinks: 'public-youtube', timestamps: true, attribution: true } as const;
    expect(timestampHref(video, on, 5000)).toBeNull();
    expect(timestampHref(yt, on, 65_000)).toBe('https://youtu.be/abc?t=65s');
    expect(timestampHref(yt, on, 5000, 2)).toBeNull();
    expect(timestampHref({ source: {} }, on, 5000)).toBeNull();
    expect(
      timestampHref(
        { source: { videoUrl: 'javascript:alert(1)' } },
        { ...on, sourceLinks: 'all' },
        1,
      ),
    ).toBeNull();
  });
});

describe('links and files in both routing modes', () => {
  const item = plainItem();
  const cards = [cardOfItem(item)];
  const modes = [
    { name: 'subdomain', ctx: context(editorialSite), root: '/', prefix: '' },
    {
      name: 'path',
      ctx: context(editorialSite, { origin: 'https://my-app.vercel.app', base: '/s/cooking' }),
      root: '/s/cooking',
      prefix: '/s/cooking',
    },
  ];

  for (const { name, ctx, root, prefix } of modes) {
    it(`${name}: every link, feed entry and sitemap entry is under the showcase’s address`, async () => {
      const out = [
        page(ctx, <HomeView ctx={ctx} cards={cards} total={1} />),
        page(ctx, <ItemView ctx={ctx} item={item} />),
        html(<TrackView ctx={ctx} track={ctx.site.tracks[0]!} cards={cards} />),
      ].join('\n');
      const hrefs = [...out.matchAll(/href="([^"]+)"/g)].map((match) => match[1]!);
      const internal = hrefs.filter((href) => href.startsWith('/'));
      expect(internal.length).toBeGreaterThan(5);
      for (const href of internal)
        expect(href === root || href.startsWith(`${prefix}/`), href).toBe(true);
      expect(internal).toContain(`${prefix}${entryPath(item)}`);
      expect(internal).toContain(`${prefix}/t/notes`);
      expect(internal).toContain(`${prefix}/feed.xml`);
      expect(out).toContain(`href="${root}" aria-label=`);

      const feed = await feedXml(ctx, cards).text();
      expect(feed).toContain(`<link>${ctx.origin}${prefix}${entryPath(item)}</link>`);
      expect(feed).toContain(`<link>${ctx.origin}${root}</link>`);
      expect(feed).toContain(`href="${ctx.origin}${prefix}/feed.xml"`);
      const sitemap = await sitemapXml(ctx, [
        { key: item.key, slug: item.slug, updatedAt: '2026-12-01T00:00:00.000Z' },
      ]).text();
      expect(sitemap).toContain(`<loc>${ctx.origin}${root}</loc>`);
      expect(sitemap).toContain(`<loc>${ctx.origin}${prefix}/t/notes</loc>`);
      expect(sitemap).toContain(
        `<loc>${ctx.origin}${prefix}${entryPath(item)}</loc><lastmod>2026-12-01T00:00:00.000Z</lastmod>`,
      );
    });
  }

  it('keeps search engines out unless the showcase asks to be listed, and always out of a preview', async () => {
    const hidden = context(editorialSite);
    const listed = context({ ...editorialSite, indexable: true });
    const previewed = context({ ...editorialSite, indexable: true }, { preview: true });
    expect(await robotsTxt(hidden).text()).toBe('User-agent: *\nDisallow: /\n');
    expect(await robotsTxt(listed).text()).toBe(
      'User-agent: *\nAllow: /\nDisallow: /search\n\nSitemap: https://cooking.example.test/sitemap.xml\n',
    );
    expect(await robotsTxt(previewed).text()).toBe('User-agent: *\nDisallow: /\n');
    const list = { cards, total: 1 };
    for (const file of [indexJson, (ctx: SiteContext) => feedXml(ctx, cards), robotsTxt]) {
      expect(file(hidden, list).headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(file(listed, list).headers.get('x-robots-tag')).toBeNull();
      expect(file(previewed, list).headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(file(previewed, list).headers.get('cache-control')).toBe('no-store');
    }
    const search = searchJson(listed, 'q', cards);
    // Search results are never stored: a withdrawn entry must not live on in a CDN.
    expect(search.headers.get('cache-control')).toBe('no-store');
    expect(await search.json()).toMatchObject({ query: 'q', items: [{ key: item.key }] });
    expect(await indexJson(listed, { cards, total: 700 }).json()).toMatchObject({
      total: 700,
      truncated: true,
    });
    const feed = await feedXml(listed, [{ ...cards[0]!, title: 'A & B <c>' }]).text();
    expect(feed).toContain('<title>A &#38; B &#60;c&#62;</title>');
  });

  it('builds search queries from words only', () => {
    expect(searchQueryOf('  Сырники & <tvorog>:* !! ')).toBe('сырники:* & tvorog:*');
    expect(searchQueryOf("'); drop table items; --")).toBe('drop:* & table:* & items:*');
    expect(searchQueryOf('!!!')).toBeNull();
  });

  it('joins image addresses to any media base: a custom domain, r2.dev, a prefix, a trailing slash', () => {
    const asset = { sha256: 'a'.repeat(64), ext: 'webp' };
    for (const [configured, expected] of [
      ['https://media.fieldbooks.page', 'https://media.fieldbooks.page'],
      ['https://pub-0123abcd.r2.dev/', 'https://pub-0123abcd.r2.dev'],
      ['https://cdn.example.com/showcase/media//', 'https://cdn.example.com/showcase/media'],
      ['http://localhost:3000/api/v1/media', 'http://localhost:3000/api/v1/media'],
    ] as const) {
      process.env.MEDIA_PUBLIC_URL = configured;
      expect(imageUrl({ tenantId: 't1', mediaBase: mediaBaseUrl() }, asset)).toBe(
        `${expected}/t1/${'a'.repeat(64)}.webp`,
      );
    }
  });
});
