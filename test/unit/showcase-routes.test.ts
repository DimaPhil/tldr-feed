import {
  type ShowcaseConfigV1,
  THEME_PRESETS,
  parseShowcaseConfig,
} from '@tldr-feed/showcase-contract';
import { describe, expect, it, vi } from 'vitest';
import type { Channel, PostPreview } from '../../src/domain/models.js';
import type {
  PublishBadge,
  PublishingJob,
  Showcase,
  ShowcaseDraft,
  ShowcaseItem,
  ShowcaseSource,
  ShowcaseSummary,
} from '../../src/domain/showcase.js';
import type { Sql } from '../../src/db/client.js';
import { UserError } from '../../src/lib/errors.js';
import { SecretBox } from '../../src/settings/secret-box.js';
import { SettingsStore } from '../../src/settings/settings-store.js';
import { presetConfig } from '../../src/showcase/preset-config.js';
import type {
  ItemDetail,
  SaveResult,
  ShowcaseDetail,
  SourceTopic,
  VerifyReport,
} from '../../src/showcase/showcase-service.js';
import { createApp } from '../../src/web/app.js';
import type { WebDeps } from '../../src/web/deps.js';
import { showcaseRoutes } from '../../src/web/routes/showcase-routes.js';
import {
  designFromForm,
  overridesFromForm,
  publishState,
  rulesFromForm,
  topicDrift,
} from '../../src/web/showcase-forms.js';
import { PostCard } from '../../src/web/views/components/post-card.js';
import { PublishButton } from '../../src/web/views/components/publish-button.js';
import { fakeShowcases, idleStats } from '../support/showcase-fake.js';

const at = new Date('2026-12-20T10:00:00Z');
const KEY = '0123456789abcdef';
const OTHER_KEY = 'fedcba9876543210';

/** A configuration that uses every part of the forms. */
const config: ShowcaseConfigV1 = (() => {
  const base = presetConfig('Cooking Fit', 'cookbook');
  return {
    ...base,
    site: {
      ...base.site,
      tagline: 'Recipes that <work>',
      about: 'About\nus',
      locale: 'ru',
      theme: { ...base.site.theme, preset: 'paper', ...THEME_PRESETS.paper },
      home: [
        { type: 'hero' },
        { type: 'trackRail', trackId: 'soups', limit: 4 },
        { type: 'latest', limit: 12 },
      ],
      tracks: [
        { id: 'main', slug: 'main', title: 'Recipes', order: 0 },
        { id: 'soups', slug: 'soups', title: 'Soups', description: 'Hot ones', order: 10 },
      ],
    },
    pipeline: {
      publish: {
        mode: 'auto',
        autoSince: '2026-12-01T10:30:45.123Z',
        requireFit: true,
        fitCriteria: 'Only real recipes',
        syncOnReanalysis: 'review',
        rules: {
          topicAllow: [7],
          topicDeny: [8],
          // Not in the order the form lists them: an unchanged choice keeps its stored order.
          categoryAny: [2, 1],
          contentTypes: ['video', 'text'],
          requireArticle: true,
          minChars: 200,
          textExcludes: ['sponsored', 'giveaway'],
        },
      },
      mapping: [
        {
          when: { topicIds: [7], categoryIds: [2, 1], channelId: 5 },
          trackId: 'soups',
          tags: ['hot'],
        },
        { when: {}, trackId: 'main' },
      ],
      defaultTrackId: 'main',
      extraction: {
        mode: 'structured_llm',
        provider: 'codex',
        model: 'gpt-x',
        promptAddendum: 'Metric units',
      },
    },
  };
})();

const showcase = (fields: Partial<Showcase> = {}): Showcase => ({
  id: 3,
  tenantId: '7e0f0f8e-5d9c-4a55-9b62-0c3a3a2a1f10',
  slug: 'cooking-fit',
  status: 'draft',
  autoPublish: false,
  autoSince: null,
  liveRevision: null,
  previewRevision: 2,
  configGeneration: 2,
  observedConfigGeneration: 2,
  pushedRevision: 2,
  siteUrl: 'https://cooking-fit.example.page',
  syncError: null,
  createdAt: at,
  updatedAt: at,
  ...fields,
});

const sources: ShowcaseSource[] = [
  {
    channelId: 5,
    topicId: 7,
    channelTitle: 'Kitchen <forum>',
    provider: 'telegram',
    topicTitle: 'Soups',
    topicHidden: false,
  },
  {
    channelId: 5,
    topicId: 9,
    channelTitle: 'Kitchen <forum>',
    provider: 'telegram',
    topicTitle: 'Old chat',
    topicHidden: true,
  },
];

const topics: SourceTopic[] = [
  { channelId: 5, topicId: 7, title: 'Soups', visible: true },
  { channelId: 5, topicId: 8, title: 'Off-topic', visible: true },
  { channelId: 5, topicId: 9, title: 'Old chat', visible: false },
];

const draft = (fields: Partial<ShowcaseDraft> = {}): ShowcaseDraft => ({
  id: 1,
  showcaseId: 3,
  brief: 'A cookbook',
  baseRevision: null,
  provider: 'codex',
  model: 'gpt-x',
  status: 'done',
  error: null,
  resultRevision: 2,
  createdAt: at,
  finishedAt: at,
  ...fields,
});

const detail = (fields: Partial<ShowcaseDetail> = {}): ShowcaseDetail => ({
  showcase: showcase(),
  sources,
  draft: { revision: 2, config },
  live: null,
  revisions: [
    { revision: 2, origin: 'agent', note: 'Drafted', createdAt: at },
    { revision: 1, origin: 'user', note: null, createdAt: at },
  ],
  counts: { published: 4, pending: 1, review: 2, failed: 1, skipped: 3, withdrawn: 0 },
  drafts: [draft()],
  ...fields,
});

const item = (fields: Partial<ShowcaseItem> = {}): ShowcaseItem => ({
  showcaseId: 3,
  itemKey: KEY,
  postId: 41,
  title: 'Borscht <classic>',
  intent: 'auto',
  status: 'published',
  frozen: false,
  updateAvailable: false,
  manualException: false,
  overrides: {},
  skipReason: null,
  error: null,
  live: true,
  dirty: false,
  running: false,
  attempts: 0,
  retryAt: null,
  queuedAt: at,
  lastPublishedAt: at,
  publishedSlug: 'borscht',
  publicUrl: `https://cooking-fit.example.page/p/borscht-${KEY}`,
  ...fields,
});

const badge = (fields: Partial<PublishBadge> = {}): PublishBadge => ({
  postId: 41,
  showcaseId: 3,
  slug: 'cooking-fit',
  showcaseStatus: 'live',
  itemKey: null,
  intent: null,
  status: null,
  live: false,
  dirty: false,
  updateAvailable: false,
  ...fields,
});

const channels = [
  { id: 5, title: 'Kitchen <forum>', provider: 'telegram', avatarUrl: null, sectionId: null },
  { id: 6, title: 'Alpha', provider: 'youtube', avatarUrl: null, sectionId: null },
] as Channel[];

function setup(options: { detail?: ShowcaseDetail | null; items?: ShowcaseItem[] } = {}) {
  const current = options.detail === undefined ? detail() : options.detail;
  const rows = options.items ?? [item()];
  const summary: ShowcaseSummary = {
    ...showcase(),
    name: 'Cooking <Fit>',
    sources: 2,
    counts: detail().counts,
  };
  const itemDetail: ItemDetail = {
    item: item({ overrides: { title: 'By hand', cover: null } }),
    derived: {
      slug: 'borscht',
      kind: 'article',
      title: 'Borscht',
      dek: 'A soup',
      language: 'ru',
      publishedAt: at.toISOString(),
      trackId: 'soups',
      tags: ['soup', 'beet'],
      featured: false,
      source: { provider: 'telegram', channelTitle: 'Kitchen' },
      cover: null,
      body: { sections: [], takeaways: [] },
      extraction: null,
      searchText: '',
    },
    published: null,
    extraction: {
      fit: { match: false, reason: 'Not a <recipe>' },
      trackId: 'soups',
      tags: [],
      extracted: null,
      warnings: ['No quantities'],
    },
  };
  const report: VerifyReport = {
    tenant: {
      slug: 'cooking-fit',
      status: 'draft',
      revision: 2,
      liveConfigRevision: null,
      previewConfigRevision: 2,
    },
    tenantMatches: true,
    missing: [KEY],
    unexpected: [OTHER_KEY],
    differing: [],
    matching: 3,
    pending: 1,
  };
  const showcases = {
    ...fakeShowcases(),
    list: vi.fn(async () => [summary]),
    create: vi.fn(async (_input: unknown) => ({ id: 9, draftId: null })),
    detail: vi.fn(async (_id: number) => current),
    sourceTopics: vi.fn(async (_id: number) => topics),
    setSources: vi.fn(async (_id: number, _sources: unknown) => {}),
    rename: vi.fn(async (_id: number, _slug: string) => {}),
    save: vi.fn(async (_id: number, _config: unknown, _options?: unknown): Promise<SaveResult> => ({
      saved: true,
      revision: 3,
    })),
    rollback: vi.fn(async (_id: number, _revision: number): Promise<SaveResult> => ({
      saved: true,
      revision: 3,
    })),
    draftWithAgent: vi.fn(async (_id: number, _input: unknown) => 2),
    previewLink: vi.fn(async (_id: number) => ({
      url: 'https://cooking-fit.example.page/?preview=t',
      expiresAt: at.toISOString(),
    })),
    goLive: vi.fn(async (_id: number) => {}),
    pause: vi.fn(async (_id: number) => {}),
    resume: vi.fn(async (_id: number) => {}),
    archive: vi.fn(async (_id: number) => {}),
    remove: vi.fn(async (_id: number) => {}),
    items: vi.fn(async (_id: number, _filter?: unknown) => rows),
    item: vi.fn(async (_id: number, key: string) => (key === KEY ? itemDetail : null)),
    publish: vi.fn(async (_id: number, _postId: number) => KEY),
    unpublish: vi.fn(async (_id: number, _key: string) => {}),
    publishAnyway: vi.fn(async (_id: number, _key: string) => {}),
    dismiss: vi.fn(async (_id: number, _key: string) => {}),
    freeze: vi.fn(async (_id: number, _key: string, _frozen: boolean) => {}),
    acceptUpdate: vi.fn(async (_id: number, _key: string) => {}),
    setOverrides: vi.fn(async (_id: number, _key: string, _overrides: unknown) => {}),
    addImage: vi.fn(async (_data: Uint8Array) => ({
      sha256: 'a'.repeat(64),
      ext: 'webp' as const,
      width: 10,
      height: 5,
    })),
    backfillPreview: vi.fn(async (_id: number, _filter?: unknown) => ({
      count: 12,
      estimatedCompletions: 12,
    })),
    backfill: vi.fn(async (_id: number, _filter?: unknown) => 12),
    retryFailed: vi.fn(async (_id?: number | null) => 2),
    verify: vi.fn(async (_id: number) => report),
    republishAll: vi.fn(async (_id: number) => 4),
    withdrawUnknown: vi.fn(async (_id: number, _keys: string[]) => 1),
    jobs: vi.fn(async (): Promise<PublishingJob[]> => []),
    testConnection: vi.fn(async () => ({
      baseDomain: 'example.page',
      contract: { min: 1, max: 1 },
      archetypes: [],
      mediaBaseUrl: 'https://media.example.page',
      assetUpload: 'presigned' as const,
      routing: 'subdomain' as const,
      compatible: true,
    })),
    retryPublishing: vi.fn(() => {}),
  };
  const postTopics = vi.fn(async (_channelId: number) => [
    { id: 7, title: 'Soups', count: 3 },
    { id: 8, title: 'Off-topic', count: 0 },
  ]);
  const settings: Record<string, string | null> = {};
  const deps = {
    showcases,
    channels: { list: async () => channels },
    posts: { topics: postTopics },
    categories: {
      list: async () => [
        { id: 1, name: 'Food', description: '' },
        { id: 2, name: 'Health', description: '' },
      ],
    },
    prompts: {
      list: async () => [
        { contentType: 'text', provider: 'claude-code', model: 'opus', prompt: 'p' },
      ],
    },
    llms: {
      list: () => [
        { id: 'claude-code', label: 'Claude Code', isConfigured: async () => true },
        { id: 'codex', label: 'Codex', isConfigured: async () => true },
      ],
      get: (id: string) => {
        if (id !== 'codex' && id !== 'claude-code')
          throw new UserError(`Unknown LLM provider "${id}"`);
        return {};
      },
    },
    sections: { list: async () => [] },
    digests: { settings: async () => [] },
    settings: {
      get: async (key: string) => settings[key] ?? null,
      isStored: async () => false,
      defaultFor: () => null,
    },
    publicUrl: null,
  };
  const app = createApp(deps as unknown as WebDeps);
  const send = (
    path: string,
    body: Record<string, string> | URLSearchParams = {},
    method = 'POST',
  ) =>
    app.request(path, {
      method,
      headers: { 'HX-Request': 'true', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
    });
  const html = async (path: string) => (await app.request(path)).text();
  return { app, deps, showcases, postTopics, settings, send, html };
}

const unescape = (text: string) =>
  text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');

const attribute = (tag: string, name: string): string | null => {
  const match = new RegExp(`\\s${name}(?:="([^"]*)")?(?=[\\s>/])`, 'u').exec(tag);
  return match ? unescape(match[1] ?? '') : null;
};

/** What a browser would submit for the form with this id, as rendered: every control's value. */
function formValues(page: string, id: string): URLSearchParams {
  const form = new RegExp(`<form id="${id}"[\\s\\S]*?</form>`, 'u').exec(page)?.[0];
  if (!form) throw new Error(`no form #${id}`);
  const live = form.replace(/<template[\s\S]*?<\/template>/gu, '');
  const values = new URLSearchParams();
  const rest = live
    .replace(/<select\b([^>]*)>([\s\S]*?)<\/select>/gu, (_all, tag: string, inner: string) => {
      const name = attribute(`${tag} `, 'name');
      const options = [...inner.matchAll(/<option\b([^>]*)>/gu)].map(([, option = '']) => ({
        value: attribute(`${option} `, 'value') ?? '',
        selected: attribute(`${option} `, 'selected') !== null,
      }));
      const chosen = options.filter((option) => option.selected);
      const multiple = attribute(`${tag} `, 'multiple') !== null;
      if (name)
        for (const option of multiple
          ? chosen
          : [chosen[0] ?? options[0]].filter((o) => o !== undefined))
          values.append(name, option.value);
      return '';
    })
    .replace(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gu, (_all, tag: string, inner: string) => {
      const name = attribute(`${tag} `, 'name');
      if (name) values.append(name, unescape(inner));
      return '';
    });
  for (const [, tag = ''] of rest.matchAll(/<input\b([^>]*)>/gu)) {
    const name = attribute(tag, 'name');
    const type = attribute(tag, 'type') ?? 'text';
    if (!name || type === 'file') continue;
    if (type === 'checkbox' && attribute(tag, 'checked') === null) continue;
    values.append(name, attribute(tag, 'value') ?? '');
  }
  return values;
}

describe('showcase list and creation', () => {
  it('lists showcases with their address, state and counts, under its own nav item', async () => {
    const { html } = setup();
    const page = await html('/showcases');
    expect(page).toContain('<a href="/showcases" aria-current="page">Showcases</a>');
    expect(page).toContain('href="/showcases/3">Cooking &lt;Fit&gt;</a>');
    expect(page).toContain('href="https://cooking-fit.example.page" target="_blank"');
    expect(page).toContain('4 published · 1 pending · 2 to review · 1 failed');
    expect(page).toContain('>Draft</span>');
    expect(page).toContain('hx-get="/showcases/new"');
  });

  it('opens New prefilled with a channel and its active topic, loading topics per channel', async () => {
    const { html, postTopics } = setup();
    const dialog = await html('/showcases/new?channel=5&topic=7');
    expect(postTopics).toHaveBeenCalledExactlyOnceWith(5);
    expect(dialog).toContain('<dialog id="new-showcase" class="dialog wide" data-modal="true">');
    expect(dialog).toContain('<option value="5" selected="">Kitchen &lt;forum&gt;</option>');
    expect(dialog).toContain('<option value="7" selected="">Soups</option>');
    expect(dialog).toContain('name="source.0.channel"');
    // The agent comes from the global text prompt and is optional.
    expect(dialog).toContain('<option value="claude-code" selected="">Claude Code</option>');
    expect(dialog).toContain('value="opus"');
    expect(dialog).not.toMatch(/name="model"[^>]*required/u);
    // Enter in a field presses the first submit button: the plain Create, not the agent's.
    const submits = [...dialog.matchAll(/<button type="submit"([^>]*)>/gu)].map(([, tag]) => tag);
    expect(submits).toHaveLength(2);
    expect(submits[0]).not.toContain('name="draft"');
    expect(submits[1]).toContain('name="draft" value="1"');
    const blank = await html('/showcases/new');
    expect(blank).toContain('<option value="" disabled="" selected="">Channel…</option>');
    expect(postTopics).toHaveBeenCalledTimes(1);
    const options = await html('/showcases/topics?source.new1.channel=5');
    expect(options).toBe(
      '<option value="">Whole channel</option><option value="7">Soups</option><option value="8">Off-topic</option>',
    );
  });

  it('says what is wrong with a subdomain while it is typed', async () => {
    const { html } = setup();
    expect(await html('/showcases/slug?slug=Cooking-Fit')).toContain('class="slug-feedback ok"');
    expect(await html('/showcases/slug?slug=a')).toContain('3–32 lowercase letters');
    expect(await html('/showcases/slug?slug=admin')).toContain('“admin” is a reserved name');
    expect(await html('/showcases/slug?slug=')).toBe(
      '<span id="slug-feedback" class="slug-feedback muted"></span>',
    );
  });

  it('validates the subdomain, then creates the showcase from its sources', async () => {
    const { send, showcases } = setup();
    for (const slug of ['-bad', 'xn--abc', 'www', 'ab']) {
      const refused = await send('/showcases', { slug, 'source.0.channel': '5' });
      expect(refused.status).toBe(422);
    }
    expect(showcases.create).not.toHaveBeenCalled();
    const created = await send(
      '/showcases',
      new URLSearchParams([
        ['slug', 'Cooking-Fit'],
        ['name', 'Cooking Fit'],
        ['archetype', 'cookbook'],
        ['source.0.channel', '5'],
        ['source.0.topic', '7'],
        ['source.new1.channel', '6'],
        ['source.new1.topic', ''],
        ['brief', 'ignored without the draft button'],
        ['provider', 'codex'],
        ['model', 'gpt-x'],
      ]),
    );
    expect(created.headers.get('HX-Redirect')).toBe('/showcases/9/design');
    expect(showcases.create).toHaveBeenCalledExactlyOnceWith({
      slug: 'cooking-fit',
      name: 'Cooking Fit',
      archetype: 'cookbook',
      sources: [
        { channelId: 5, topicId: 7 },
        { channelId: 6, topicId: null },
      ],
    });
  });

  it('drafts with an agent only when asked, and never creates one it cannot draft', async () => {
    const { send, showcases } = setup();
    const fields = { slug: 'soups', 'source.0.channel': '5', brief: 'Soups only', draft: '1' };
    expect((await send('/showcases', { ...fields, provider: 'codex', model: '' })).status).toBe(
      422,
    );
    expect((await send('/showcases', { ...fields, provider: 'nope', model: 'm' })).status).toBe(
      422,
    );
    expect(showcases.create).not.toHaveBeenCalled();
    await send('/showcases', { ...fields, provider: 'codex', model: 'gpt-x' });
    expect(showcases.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        brief: 'Soups only',
        agent: { provider: 'codex', model: 'gpt-x' },
      }),
    );
  });
});

describe('a showcase page', () => {
  it('shows the header with what its state allows, and the three tabs', async () => {
    const { html } = setup();
    const page = await html('/showcases/3');
    expect(page).toContain('<span class="showcase-title">Cooking Fit</span>');
    expect(page).toContain('<a href="/showcases/3" aria-current="page">Items</a>');
    expect(page).toContain('<a href="/showcases/3/design">Design &amp; Taxonomy</a>');
    expect(page).toContain('<a href="/showcases/3/rules">Rules &amp; Extraction</a>');
    // Preview mints a link: a write, so a button that posts, never a link that a GET follows.
    expect(page).toContain('hx-post="/showcases/3/preview" hx-target="this" hx-swap="outerHTML"');
    expect(page).not.toContain('href="/showcases/3/preview"');
    // Going live names public visibility and content rights.
    expect(page).toMatch(
      /hx-post="\/showcases\/3\/live" hx-confirm="[^"]*public[^"]*right to publish/u,
    );
    expect(page).toContain('hx-post="/showcases/3/pause"');
    expect(page).toContain('hx-post="/showcases/3/archive"');
    expect(page).toContain('hx-post="/showcases/3/verify"');
    expect(page).toContain('hx-post="/showcases/3/republish"');
    expect(page).not.toContain('hx-post="/showcases/3/resume"');
    expect(page).not.toContain('hx-delete="/showcases/3"');
    // Publish existing: a date range, a topic of the sources and a limit.
    expect(page).toContain('hx-post="/showcases/3/backfill/preview"');
    expect(page).toContain('<option value="8">Off-topic</option>');
    expect(page).not.toContain('<option value="9">Old chat</option>');
  });

  it('offers only Resume when paused, and only Delete once archived', async () => {
    const paused = setup({ detail: detail({ showcase: showcase({ status: 'paused' }) }) });
    const page = await paused.html('/showcases/3');
    expect(page).toContain('hx-post="/showcases/3/resume"');
    expect(page).not.toContain('hx-post="/showcases/3/live"');
    const archived = setup({ detail: detail({ showcase: showcase({ status: 'archived' }) }) });
    const gone = await archived.html('/showcases/3');
    expect(gone).toContain('hx-delete="/showcases/3"');
    expect(gone).not.toContain('/showcases/3/preview');
    expect(gone).not.toContain('hx-post="/showcases/3/archive"');
    expect((await setup({ detail: null }).app.request('/showcases/3')).status).toBe(404);
  });

  it('runs each header action through the facade and re-renders the header', async () => {
    const { send, showcases } = setup();
    for (const action of ['live', 'pause', 'resume', 'archive'] as const) {
      const response = await send(`/showcases/3/${action}`);
      expect(await response.text()).toContain('id="showcase-head"');
      expect(response.headers.get('HX-Trigger')).toContain('toast');
    }
    expect(showcases.goLive).toHaveBeenCalledExactlyOnceWith(3);
    expect(showcases.pause).toHaveBeenCalledExactlyOnceWith(3);
    expect(showcases.resume).toHaveBeenCalledExactlyOnceWith(3);
    expect(showcases.archive).toHaveBeenCalledExactlyOnceWith(3);
    const republished = await send('/showcases/3/republish');
    expect(republished.headers.get('HX-Trigger')).toContain('4 entries queued');
    expect(showcases.republishAll).toHaveBeenCalledExactlyOnceWith(3);
    const removed = await send('/showcases/3', {}, 'DELETE');
    expect(removed.headers.get('HX-Redirect')).toBe('/showcases');
    expect(showcases.remove).toHaveBeenCalledExactlyOnceWith(3);
    const renamed = await send('/showcases/3/rename', { slug: 'Soups' });
    expect(renamed.headers.get('HX-Redirect')).toBe('/showcases/3');
    expect(showcases.rename).toHaveBeenCalledExactlyOnceWith(3, 'soups');
  });

  it('mints a preview link only for a guarded POST, and answers with a link for a new tab', async () => {
    const { send, showcases, app } = setup();
    // Following a link (or an image, or a prefetch) mints nothing.
    const followed = await app.request('/showcases/3/preview');
    expect([404, 405]).toContain(followed.status);
    expect(followed.headers.get('location')).toBeNull();
    // Nor does a write another site could send: refused exactly like the other mutations.
    const plain = await app.request('/showcases/3/preview', { method: 'POST' });
    expect(plain.status).toBe(403);
    const crossSite = await app.request('/showcases/3/preview', {
      method: 'POST',
      headers: { 'HX-Request': 'true', 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(crossSite.status).toBe(403);
    expect(showcases.previewLink).not.toHaveBeenCalled();

    const minted = await send('/showcases/3/preview');
    expect(minted.status).toBe(200);
    expect(showcases.previewLink).toHaveBeenCalledExactlyOnceWith(3);
    // The link carries a token: it is not kept by any cache.
    expect(minted.headers.get('Cache-Control')).toBe('no-store');
    expect(minted.headers.get('location')).toBeNull();
    const link = await minted.text();
    expect(link).toContain(
      '<a class="btn" href="https://cooking-fit.example.page/?preview=t" target="_blank" rel="noopener noreferrer"',
    );
    expect(link).toContain('Open preview');

    showcases.previewLink.mockResolvedValueOnce({
      url: 'javascript:alert(1)',
      expiresAt: at.toISOString(),
    });
    expect((await send('/showcases/3/preview')).status).toBe(422);
    showcases.previewLink.mockRejectedValueOnce(
      new UserError('The showcase refused the ingest key'),
    );
    const refused = await send('/showcases/3/preview');
    expect(refused.status).toBe(422);
    expect(await refused.text()).toBe('The showcase refused the ingest key');
  });

  it('verifies against the public app and withdraws what should not be there', async () => {
    const { send, showcases } = setup();
    const report = await (await send('/showcases/3/verify')).text();
    expect(report).toContain('3 matching · 1 pending · 1 missing · 0 differing · 1 unexpected');
    expect(report).toContain('Site matches');
    expect(report).toContain('Withdraw 1 unexpected');
    expect(report).toContain('Republish all repairs it');
    const withdrawn = await send('/showcases/3/withdraw-unknown', { keys: OTHER_KEY });
    expect(showcases.withdrawUnknown).toHaveBeenCalledExactlyOnceWith(3, [OTHER_KEY]);
    expect(withdrawn.headers.get('HX-Trigger')).toContain('1 entry queued for withdrawal');
  });

  it('counts a backfill as a dry run before it adds anything', async () => {
    const { send, showcases } = setup();
    const form = { since: '2026-12-01', until: '2026-12-10', topic: '7', limit: '40' };
    const preview = await (await send('/showcases/3/backfill/preview', form)).text();
    const filter = {
      since: new Date('2026-12-01T00:00:00.000Z'),
      until: new Date('2026-12-10T23:59:59.999Z'),
      topicId: 7,
      limit: 40,
    };
    expect(showcases.backfillPreview).toHaveBeenCalledExactlyOnceWith(3, filter);
    expect(showcases.backfill).not.toHaveBeenCalled();
    expect(preview).toContain('<strong>12</strong> posts would be added');
    expect(preview).toContain('12 model calls');
    expect(preview).toContain('hx-post="/showcases/3/backfill" hx-include="closest form"');
    const run = await send('/showcases/3/backfill', form);
    expect(showcases.backfill).toHaveBeenCalledExactlyOnceWith(3, filter);
    expect(await run.text()).toContain('12 posts added to the queue');
    // Every field is optional.
    await send('/showcases/3/backfill/preview', { since: 'soon', limit: '-1' });
    expect(showcases.backfillPreview).toHaveBeenLastCalledWith(3, {});
    showcases.backfillPreview.mockResolvedValueOnce({ count: 0, estimatedCompletions: 0 });
    expect(await (await send('/showcases/3/backfill/preview')).text()).not.toContain('hx-post');
  });
});

describe('items', () => {
  const rows = [
    item(),
    item({
      itemKey: OTHER_KEY,
      title: 'Held',
      status: 'review',
      live: false,
      skipReason: 'Not a recipe',
      publicUrl: null,
    }),
    item({ itemKey: 'aaaaaaaaaaaaaaaa', title: 'Changed', updateAvailable: true, frozen: true }),
    item({ itemKey: 'bbbbbbbbbbbbbbbb', title: 'Going', intent: 'withhold', dirty: true }),
    item({
      itemKey: 'cccccccccccccccc',
      title: 'Broken',
      status: 'failed',
      live: false,
      error: 'Boom',
    }),
    item({
      itemKey: 'dddddddddddddddd',
      title: 'Left out',
      status: 'skipped',
      live: false,
      skipReason: 'Too short',
      overrides: { title: 'x' },
    }),
    item({
      itemKey: 'eeeeeeeeeeeeeeee',
      title: 'Coming',
      intent: 'publish',
      status: 'pending',
      live: false,
      dirty: true,
      publicUrl: null,
    }),
  ];

  it('lists entries with their state and the actions it allows, filtered from the URL', async () => {
    const { html, showcases } = setup({ items: rows });
    const page = await html('/showcases/3?status=review&bogus=1');
    expect(showcases.items).toHaveBeenCalledExactlyOnceWith(3, {
      status: 'review',
      limit: 51,
      offset: 0,
    });
    expect(page).toContain('<option value="review" selected="">Needs review</option>');
    const row = (key: string) =>
      new RegExp(`<div class="job-row item-row" id="item-${key}"[\\s\\S]*?</div>`, 'u').exec(
        page,
      )![0];
    // Published: freeze and unpublish, with its public address.
    expect(row(KEY)).toContain('<span class="badge ok">Published</span>');
    expect(row(KEY)).toContain(`hx-post="/showcases/3/items/${KEY}/freeze"`);
    expect(row(KEY)).toContain(`hx-post="/showcases/3/items/${KEY}/unpublish"`);
    expect(row(KEY)).toContain(`href="https://cooking-fit.example.page/p/borscht-${KEY}"`);
    expect(row(KEY)).toContain('Borscht &lt;classic&gt;');
    // Needs review: the reason, publish anyway or dismiss.
    expect(row(OTHER_KEY)).toContain('data-tip="Not a recipe">Needs review</span>');
    expect(row(OTHER_KEY)).toContain(`/items/${OTHER_KEY}/publish-anyway"`);
    expect(row(OTHER_KEY)).toContain(`/items/${OTHER_KEY}/dismiss"`);
    expect(row(OTHER_KEY)).not.toContain('/unpublish"');
    // A frozen entry with an update waiting.
    expect(row('aaaaaaaaaaaaaaaa')).toContain('Update available');
    expect(row('aaaaaaaaaaaaaaaa')).toContain('/accept"');
    expect(row('aaaaaaaaaaaaaaaa')).toContain('/unfreeze"');
    // Unpublished here, still served there.
    expect(row('bbbbbbbbbbbbbbbb')).toContain('Withdrawal pending');
    expect(row('bbbbbbbbbbbbbbbb')).toContain('/publish"');
    expect(row('bbbbbbbbbbbbbbbb')).not.toContain('/freeze"');
    expect(row('cccccccccccccccc')).toContain('data-tip="Boom">Failed</span>');
    expect(row('cccccccccccccccc')).toContain('/publish"');
    // Queued for the site: it can be taken out again, not published once more.
    expect(row('eeeeeeeeeeeeeeee')).toContain('<span class="badge">Queued</span>');
    expect(row('eeeeeeeeeeeeeeee')).toMatch(/\/unpublish"[^>]*>Cancel</u);
    expect(row('eeeeeeeeeeeeeeee')).not.toContain('/publish"');
    expect(row('dddddddddddddddd')).toContain('data-tip="Too short">Skipped</span>');
    expect(row('dddddddddddddddd')).toContain('data-tip="Set by hand: title">Edited</span>');
    expect(page).toContain('hx-post="/showcases/3/retry-failed"');
    expect(page).not.toContain('load-more');
  });

  it('pages through the entries, keeping the filter', async () => {
    const many = Array.from({ length: 51 }, (_, i) =>
      item({ itemKey: i.toString(16).padStart(16, '0') }),
    );
    const { html, showcases } = setup({ items: many });
    const page = await html('/showcases/3?status=live');
    expect(page.match(/class="job-row item-row"/gu)).toHaveLength(50);
    expect(page).toContain('hx-get="/showcases/3/items?status=live&amp;offset=50"');
    const more = await html('/showcases/3/items?status=live&offset=50');
    expect(showcases.items).toHaveBeenLastCalledWith(3, { status: 'live', limit: 51, offset: 50 });
    expect(more).not.toContain('<html');
  });

  it('sends each action to its facade method and answers with the row', async () => {
    const { send, showcases } = setup();
    const act = async (action: string) => {
      const response = await send(`/showcases/3/items/${KEY}/${action}`);
      expect(await response.text()).toContain(`id="item-${KEY}"`);
    };
    await act('publish-anyway');
    expect(showcases.publishAnyway).toHaveBeenCalledExactlyOnceWith(3, KEY);
    await act('dismiss');
    expect(showcases.dismiss).toHaveBeenCalledExactlyOnceWith(3, KEY);
    await act('freeze');
    expect(showcases.freeze).toHaveBeenLastCalledWith(3, KEY, true);
    await act('unfreeze');
    expect(showcases.freeze).toHaveBeenLastCalledWith(3, KEY, false);
    await act('accept');
    expect(showcases.acceptUpdate).toHaveBeenCalledExactlyOnceWith(3, KEY);
    await act('unpublish');
    expect(showcases.unpublish).toHaveBeenCalledExactlyOnceWith(3, KEY);
    await act('publish');
    expect(showcases.publish).toHaveBeenCalledExactlyOnceWith(3, 41);
    expect((await send(`/showcases/3/items/${KEY}/constructor`)).status).toBe(404);
    expect((await send(`/showcases/3/items/not-a-key/freeze`)).status).toBe(404);
    expect((await send(`/showcases/3/items/${OTHER_KEY}/publish`)).status).toBe(404);
    const retried = await send('/showcases/3/retry-failed');
    expect(showcases.retryFailed).toHaveBeenCalledExactlyOnceWith(3);
    expect(await retried.text()).toContain('id="showcase-tab"');
  });

  it('edits what an entry says by hand: empty fields follow the post', async () => {
    const { html, send, showcases } = setup();
    const dialog = await html(`/showcases/3/items/${KEY}`);
    expect(dialog).toContain('<dialog id="item-dialog" class="dialog wide" data-modal="true">');
    expect(dialog).toContain('name="title" maxlength="300" value="By hand" placeholder="Borscht"');
    expect(dialog).toContain('placeholder="soup, beet"');
    expect(dialog).toContain('<option value="">By the mapping (Soups)</option>');
    expect(dialog).toContain('<option value="none" selected="">No cover</option>');
    expect(dialog).toContain('No fit</span>Not a &lt;recipe&gt;');
    expect(dialog).toContain('data-tip="No quantities"');
    const saved = await send(`/showcases/3/items/${KEY}/overrides`, {
      title: 'Borscht, properly',
      dek: '',
      slug: 'borscht-properly',
      trackId: 'soups',
      tags: 'soup, winter ,',
      featured: 'yes',
      cover: 'none',
      extraction: '{"servings": 6}',
    });
    expect(await saved.text()).toContain(`id="item-${KEY}"`);
    expect(showcases.setOverrides).toHaveBeenCalledExactlyOnceWith(3, KEY, {
      title: 'Borscht, properly',
      slug: 'borscht-properly',
      trackId: 'soups',
      tags: ['soup', 'winter'],
      featured: true,
      cover: null,
      extraction: { servings: 6 },
    });
    // Archetype fields are validated as a JSON object before anything is saved.
    for (const extraction of ['{nope', '[1]', '"text"']) {
      const refused = await send(`/showcases/3/items/${KEY}/overrides`, { extraction });
      expect(refused.status).toBe(422);
    }
    expect(showcases.setOverrides).toHaveBeenCalledTimes(1);
    await send(`/showcases/3/items/${KEY}/overrides`, { clear: '1', title: 'ignored' });
    expect(showcases.setOverrides).toHaveBeenLastCalledWith(3, KEY, {});
  });

  it('uploads a cover through the image store', async () => {
    const { app, showcases } = setup();
    const form = new FormData();
    form.set(
      'coverFile',
      new File([new Uint8Array([1, 2, 3])], 'cover.png', { type: 'image/png' }),
    );
    form.set('cover', '');
    await app.request(`/showcases/3/items/${KEY}/overrides`, {
      method: 'POST',
      headers: { 'HX-Request': 'true' },
      body: form,
    });
    expect(showcases.addImage).toHaveBeenCalledExactlyOnceWith(new Uint8Array([1, 2, 3]));
    expect(showcases.setOverrides).toHaveBeenCalledExactlyOnceWith(3, KEY, {
      cover: { sha256: 'a'.repeat(64), ext: 'webp', width: 10, height: 5 },
    });
  });
});

describe('design and taxonomy', () => {
  it('renders the public half as a form, with the agent, the JSON and the revisions', async () => {
    expect(parseShowcaseConfig(config)).toMatchObject({ ok: true });
    const { html } = setup();
    const page = await html('/showcases/3/design');
    expect(page).toContain(
      '<a href="/showcases/3/design" aria-current="page">Design &amp; Taxonomy</a>',
    );
    expect(page).toContain('name="tagline" maxlength="200" value="Recipes that &lt;work&gt;"');
    expect(page).toContain('<option value="cookbook" selected="">Cookbook</option>');
    // Choosing a preset fills the swatches from the contract's presets (app.js).
    expect(page).toContain(
      'data-theme-presets="{&quot;paper&quot;:{&quot;color&quot;:{&quot;bg&quot;:&quot;#fbfaf7&quot;',
    );
    expect(page).toContain(
      `type="color" name="color.accent" value="${THEME_PRESETS.paper.color.accent}"`,
    );
    expect(page).toContain(`type="color" name="dark.bg" value="${THEME_PRESETS.paper.dark!.bg}"`);
    expect(page).toContain('<option value="playfair" selected="">Playfair</option>');
    expect(page).toContain('name="home.1.type"');
    expect(page).toContain('<option value="trackRail" selected="">One track</option>');
    expect(page).toContain('name="tracks.1.id" class="code" value="soups"');
    // Topics the configuration names that the channels no longer list.
    expect(page).toMatch(/class="badge danger" data-tip="[^"]*Old chat[^"]*">Topics changed · 1</u);
    // The agent: a brief, the model pickers other pages use, and how the last draft went.
    expect(page).toContain('hx-post="/showcases/3/draft"');
    expect(page).toContain('Draft with agent');
    expect(page).toContain('Refine with AI');
    expect(page).toContain('hx-get="/llm/models"');
    expect(page).toContain('Drafted revision 2');
    expect(page).not.toContain('hx-get="/showcases/3/draft"');
    // The JSON editor holds the whole configuration; the history rolls back in one click.
    expect(page).toContain('&quot;defaultTrackId&quot;: &quot;main&quot;');
    expect(page).toContain('hx-post="/showcases/3/rollback/1"');
    expect(page).not.toContain('hx-post="/showcases/3/rollback/2"');
  });

  it('saves an untouched form as the very configuration it showed', async () => {
    const { html, send, showcases } = setup();
    const values = formValues(await html('/showcases/3/design'), 'design-form');
    const saved = await send('/showcases/3/design', values);
    expect(showcases.save).toHaveBeenCalledExactlyOnceWith(3, config, { confirmImpact: false });
    expect(saved.headers.get('HX-Trigger')).toContain('Design saved');
    expect(await saved.text()).toContain('id="showcase-tab"');
  });

  it('applies what the form changes, keeping the private half', async () => {
    const { html, send, showcases } = setup();
    const values = formValues(await html('/showcases/3/design'), 'design-form');
    values.set('name', 'Soup Club');
    values.delete('dark');
    values.delete('indexable');
    values.set('home.0.type', 'featured');
    values.set('home.0.limit', '3');
    values.append('tracks.new1.title', 'Salads');
    values.append('tracks.new1.id', 'salads');
    values.append('tracks.new1.slug', 'salads');
    values.append('tracks.new1.description', '');
    values.append('tracks.new1.order', '20');
    await send('/showcases/3/design', values);
    const [, saved] = showcases.save.mock.calls[0]!;
    const { site, pipeline } = saved as ShowcaseConfigV1;
    expect(pipeline).toEqual(config.pipeline);
    expect(site.name).toBe('Soup Club');
    expect(site.theme.dark).toBeUndefined();
    expect(site.home[0]).toEqual({ type: 'featured', limit: 3 });
    expect(site.tracks.at(-1)).toEqual({
      id: 'salads',
      slug: 'salads',
      title: 'Salads',
      order: 20,
    });
    expect(parseShowcaseConfig(saved)).toMatchObject({ ok: true });
  });

  it('shows the problems of a refused save, with what was typed', async () => {
    const { send, showcases } = setup();
    showcases.save.mockResolvedValueOnce({
      saved: false,
      issues: [{ path: 'site.theme.color.muted', message: 'muted on bg has contrast 2.10' }],
    });
    const response = await send('/showcases/3/design', {
      name: 'Typed <name>',
      'color.muted': '#eeeeee',
    });
    const page = await response.text();
    expect(response.status).toBe(200);
    expect(page).toContain('<code>site.theme.color.muted</code> muted on bg has contrast 2.10');
    expect(page).toContain('value="Typed &lt;name&gt;"');
    expect(page).toContain('name="color.muted" value="#eeeeee"');
    expect(response.headers.get('HX-Trigger')).toBeNull();
  });

  it('validates the JSON editor and saves the whole configuration', async () => {
    const { send, showcases } = setup();
    const broken = await (await send('/showcases/3/config', { config: '{ "site": ' })).text();
    expect(showcases.save).not.toHaveBeenCalled();
    expect(broken).toContain('Not valid JSON');
    expect(broken).toContain('<details class="prompt-row" id="config-json" open="">');
    expect(broken).toContain('{ &quot;site&quot;:</textarea>');
    showcases.save.mockResolvedValueOnce({
      saved: false,
      issues: [{ path: 'pipeline.defaultTrackId', message: 'track "x" does not exist' }],
    });
    const invalid = await (await send('/showcases/3/config', { config: '{"a":1}' })).text();
    expect(showcases.save).toHaveBeenLastCalledWith(3, { a: 1 }, { confirmImpact: false });
    expect(invalid).toContain('<code>pipeline.defaultTrackId</code>');
    expect(invalid).toContain('{&quot;a&quot;:1}</textarea>');
    const saved = await send('/showcases/3/config', { config: JSON.stringify(config) });
    expect(showcases.save).toHaveBeenLastCalledWith(3, config, { confirmImpact: false });
    expect(saved.headers.get('HX-Trigger')).toContain('Configuration saved');
  });

  it('rolls back to a revision in one click', async () => {
    const { send, showcases } = setup();
    const response = await send('/showcases/3/rollback/1');
    expect(showcases.rollback).toHaveBeenCalledExactlyOnceWith(3, 1);
    expect(response.headers.get('HX-Trigger')).toContain('Revision 1 is current again');
    expect(await response.text()).toContain('id="showcase-tab"');
  });

  it('starts an agent draft or a refinement and polls until it is done', async () => {
    const running = detail({ drafts: [draft({ status: 'running', resultRevision: null })] });
    const { send, showcases, app } = setup({ detail: running });
    const started = await send('/showcases/3/draft', {
      brief: 'Warmer colors',
      provider: 'codex',
      model: 'gpt-x',
      refine: '1',
    });
    expect(showcases.draftWithAgent).toHaveBeenCalledExactlyOnceWith(3, {
      brief: 'Warmer colors',
      provider: 'codex',
      model: 'gpt-x',
      refine: true,
    });
    const status = await started.text();
    expect(status).toContain('hx-get="/showcases/3/draft"');
    expect(status).toContain('every 3s');
    expect(status).toContain('The agent is writing');
    await send('/showcases/3/draft', { brief: 'A cookbook', provider: 'codex', model: 'gpt-x' });
    expect(showcases.draftWithAgent).toHaveBeenLastCalledWith(
      3,
      expect.objectContaining({ refine: false }),
    );
    const polled = await app.request('/showcases/3/draft');
    expect(polled.headers.get('HX-Refresh')).toBeNull();
    // Done: the page reloads to show the configuration the agent wrote.
    showcases.detail.mockResolvedValueOnce(detail());
    const done = await app.request('/showcases/3/draft');
    expect(done.headers.get('HX-Refresh')).toBe('true');
    expect(await done.text()).not.toContain('hx-get');
    showcases.detail.mockResolvedValueOnce(
      detail({ drafts: [draft({ status: 'failed', error: 'No <quota>' })] }),
    );
    expect(await (await app.request('/showcases/3/draft')).text()).toContain(
      'data-tip="No &lt;quota&gt;">Draft failed',
    );
  });
});

describe('rules and extraction', () => {
  it('renders the private half as a form, with the sources', async () => {
    const { html } = setup();
    const page = await html('/showcases/3/rules');
    expect(page).toContain('hx-post="/showcases/3/sources"');
    expect(page).toContain('<option value="9" selected="">Old chat (hidden)</option>');
    expect(page).toContain('<option value="auto" selected="">Published when analyzed</option>');
    expect(page).toContain('name="autoSince" value="2026-12-01T10:30"');
    expect(page).toContain('<option value="review" selected="">Hold it for review</option>');
    expect(page).toMatch(
      /<select multiple="" name="topicAllow"[^>]*><option value="7" selected="">Soups<\/option><option value="8">Off-topic/u,
    );
    expect(page).toContain('name="contentTypes" value="video" checked=""');
    expect(page).toContain('name="requireFit" value="1" checked=""');
    expect(page).toContain('Only real recipes</textarea>');
    expect(page).toContain('name="mapping.0.tags" class="grow" value="hot"');
    expect(page).toContain('<option value="structured_llm" selected="">');
    // Only the agents that can extract, picked like everywhere else.
    expect(page).toContain('<option value="codex" selected="">Codex</option>');
    expect(page).toContain(
      'name="model" list="models-extraction-3" placeholder="Model" aria-label="Model" value="gpt-x"',
    );
  });

  it('saves an untouched form as the very configuration it showed', async () => {
    const { html, send, showcases } = setup();
    const values = formValues(await html('/showcases/3/rules'), 'rules-form');
    const saved = await send('/showcases/3/rules', values);
    expect(showcases.save).toHaveBeenCalledExactlyOnceWith(3, config, { confirmImpact: false });
    expect(saved.headers.get('HX-Trigger')).toContain('Rules saved');
  });

  it('shows what a pipeline change publishes and withdraws, and saves once confirmed', async () => {
    const { html, send, showcases } = setup();
    const values = formValues(await html('/showcases/3/rules'), 'rules-form');
    values.set('minChars', '500');
    showcases.save.mockResolvedValueOnce({
      saved: false,
      impact: { add: 3, remove: 7, rederive: 40 },
    });
    const response = await send('/showcases/3/rules', values);
    const page = await response.text();
    expect(showcases.save).toHaveBeenLastCalledWith(
      3,
      expect.objectContaining({
        pipeline: expect.objectContaining({
          publish: expect.objectContaining({ rules: expect.objectContaining({ minChars: 500 }) }),
        }),
      }),
      { confirmImpact: false },
    );
    expect(page).toContain('<strong class="plus">+3</strong> / <strong class="minus">−7</strong>');
    expect(page).toContain('40 derived again');
    expect(page).toContain('name="confirmImpact" value="1"');
    // The form still holds what was typed, so confirming sends the same change.
    expect(page).toContain('name="minChars" class="short" min="0" max="100000" value="500"');
    expect(response.headers.get('HX-Trigger')).toBeNull();
    const confirmed = formValues(page, 'rules-form');
    confirmed.set('confirmImpact', '1');
    const saved = await send('/showcases/3/rules', confirmed);
    expect(showcases.save).toHaveBeenLastCalledWith(3, expect.anything(), { confirmImpact: true });
    expect(
      (showcases.save.mock.calls.at(-1)![1] as ShowcaseConfigV1).pipeline.publish.rules.minChars,
    ).toBe(500);
    expect(await saved.text()).not.toContain('confirmImpact');
  });

  it('replaces the sources', async () => {
    const { send, showcases } = setup();
    const response = await send(
      '/showcases/3/sources',
      new URLSearchParams([
        ['source.0.channel', '6'],
        ['source.0.topic', ''],
        ['source.new1.channel', '5'],
        ['source.new1.topic', '8'],
        ['source.new2.channel', ''],
      ]),
    );
    expect(showcases.setSources).toHaveBeenCalledExactlyOnceWith(3, [
      { channelId: 6, topicId: null },
      { channelId: 5, topicId: 8 },
    ]);
    expect(await response.text()).toContain('id="showcase-tab"');
  });
});

describe('showcase forms', () => {
  it('leaves what a form does not change exactly as stored', () => {
    const plain = presetConfig('Plain');
    const stored: ShowcaseConfigV1 = {
      ...plain,
      pipeline: {
        ...plain.pipeline,
        publish: {
          ...plain.pipeline.publish,
          fitCriteria: '',
          rules: { topicDeny: [], requireArticle: false },
        },
        mapping: [{ when: { topicIds: [] }, trackId: 'main', tags: [] }],
      },
    };
    const sent = {
      mode: 'manual',
      syncOnReanalysis: 'auto',
      defaultTrackId: 'main',
      extractionMode: 'direct',
      provider: 'claude-code',
      model: '',
      'mapping.0.trackId': 'main',
    };
    expect(rulesFromForm(stored, sent)).toEqual(stored);
    // An agent only counts once a model is chosen for it, or extraction needs one.
    expect(rulesFromForm(stored, { ...sent, model: 'opus' }).pipeline.extraction).toEqual({
      mode: 'direct',
      provider: 'claude-code',
      model: 'opus',
    });
    expect(
      rulesFromForm(stored, { ...sent, autoSince: '2026-12-24T08:15' }).pipeline.publish.autoSince,
    ).toBe('2026-12-24T08:15:00.000Z');
    expect(
      rulesFromForm(stored, { ...sent, textExcludes: 'a\r\n\n b ' }).pipeline.publish.rules
        .textExcludes,
    ).toEqual(['a', 'b']);
    const design = designFromForm(
      stored,
      { name: 'Renamed', preset: 'slate', logoRemove: '1' },
      null,
    );
    expect(design.pipeline).toBe(stored.pipeline);
    expect(design.site.logo).toBeNull();
    expect(design.site.theme.color).toEqual(stored.site.theme.color);
  });

  it('reads overrides, keeping an uploaded cover unless it is replaced or removed', () => {
    const kept = { sha256: 'b'.repeat(64), ext: 'jpg' as const, width: 4, height: 4 };
    const fresh = { ...kept, sha256: 'c'.repeat(64) };
    expect(overridesFromForm({}, { cover: kept }, null)).toEqual({});
    expect(overridesFromForm({ cover: 'keep' }, { cover: kept }, null)).toEqual({ cover: kept });
    expect(overridesFromForm({ cover: 'keep' }, { cover: kept }, fresh)).toEqual({ cover: fresh });
    expect(overridesFromForm({ featured: 'no', tags: ' a ,, b' }, {}, null)).toEqual({
      featured: false,
      tags: ['a', 'b'],
    });
    expect(overridesFromForm({ extraction: 'null' }, {}, null)).toBe(
      'Archetype fields must be a JSON object',
    );
  });

  it('finds the topics a configuration names that the channels no longer list', () => {
    expect(topicDrift(config, sources, topics)).toEqual([
      'Source topic “Old chat” is no longer listed in Kitchen <forum>',
    ]);
    const drifted: ShowcaseConfigV1 = {
      ...config,
      pipeline: {
        ...config.pipeline,
        publish: { ...config.pipeline.publish, rules: { topicAllow: [9], topicDeny: [77] } },
        mapping: [{ when: { topicIds: [9] }, trackId: 'soups' }],
      },
    };
    expect(topicDrift(drifted, sources, topics)).toEqual([
      'Source topic “Old chat” is no longer listed in Kitchen <forum>',
      'The allowed topics name “Old chat”, which is no longer listed',
      'The excluded topics name “#77”, which is no longer listed',
      'Track “Soups” is mapped from “Old chat”, which is no longer listed',
      'Topic “Soups” has no track of its own: it goes to “Recipes”',
    ]);
  });
});

describe('writes need the htmx header', () => {
  it('refuses every showcase mutation without it, before the facade is asked', async () => {
    const { app, showcases, deps } = setup();
    const writes = [
      ...showcaseRoutes(deps as unknown as WebDeps).routes,
      ...[
        '/admin/showcase/test',
        '/admin/showcase/resume',
        '/jobs/publishing/retry',
        '/jobs/publishing/resume',
      ].map((path) => ({ method: 'POST', path })),
    ].filter((route) => route.method !== 'GET');
    expect(writes.length).toBeGreaterThanOrEqual(25);
    for (const { method, path } of writes) {
      const url = path
        .replace(':id', '3')
        .replace(':showcase', '3')
        .replace(':key', KEY)
        .replace(':revision', '1')
        .replace(':action', 'freeze');
      const plain = await app.request(url, {
        method,
        body: new URLSearchParams({ slug: 'soups' }),
      });
      expect(plain.status, `${method} ${url}`).toBe(403);
      const crossSite = await app.request(url, {
        method,
        headers: { 'HX-Request': 'true', 'Sec-Fetch-Site': 'cross-site' },
      });
      expect(crossSite.status, `${method} ${url}`).toBe(403);
    }
    for (const [name, method] of Object.entries(showcases))
      expect(method, name).not.toHaveBeenCalled();
  });
});

const post = (id: number, channelId = 5): PostPreview =>
  ({
    id,
    channelId,
    channelProvider: 'telegram',
    publishedAt: new Date(Date.UTC(2026, 11, 20 - id)),
    title: null,
    text: `Post ${id}`,
    url: `https://t.me/x/${id}`,
    links: [],
    status: 'done',
    summary: null,
    categories: [],
    error: null,
    media: [],
    frames: [],
    article: null,
    transcript: null,
  }) as unknown as PostPreview;

const button = (badges: PublishBadge[] | undefined, settle = false, waited = 0) =>
  String(PublishButton({ postId: 41, badges, settle, waited }) ?? '');

describe('publish buttons', () => {
  it('renders nothing for a post no showcase takes', () => {
    expect(button(undefined)).toBe('');
    expect(button([])).toBe('');
    expect(PostCard({ post: post(41) }).toString()).not.toContain('publish');
    expect(PostCard({ post: post(41), badges: [badge()] }).toString()).toContain('id="publish-41"');
  });

  it('publishes or unpublishes in one click for a single showcase, showing the state', () => {
    const none = button([badge()]);
    expect(none).toContain('data-state="none"');
    expect(none).toContain('hx-post="/posts/41/showcases/3/publish"');
    expect(none).toContain('data-tip="Publish on cooking-fit"');
    const published = button([
      badge({ itemKey: KEY, intent: 'publish', status: 'published', live: true }),
    ]);
    expect(published).toContain('data-state="published"');
    expect(published).toContain('hx-post="/posts/41/showcases/3/unpublish"');
    expect(published).toContain(`hx-vals="{&quot;key&quot;:&quot;${KEY}&quot;}"`);
    expect(published).toContain('aria-pressed="true"');
    const states = {
      pending: badge({ itemKey: KEY, intent: 'publish', status: 'pending', dirty: true }),
      review: badge({ itemKey: KEY, intent: 'auto', status: 'review' }),
      failed: badge({ itemKey: KEY, intent: 'publish', status: 'failed' }),
      withdrawing: badge({
        itemKey: KEY,
        intent: 'withhold',
        status: 'published',
        live: true,
        dirty: true,
      }),
      none: badge({ itemKey: KEY, intent: 'withhold', status: 'withdrawn' }),
    };
    for (const [state, value] of Object.entries(states)) expect(publishState(value)).toBe(state);
    expect(button([states.review])).toContain(
      'Needs review · click to publish anyway on cooking-fit',
    );
    expect(button([states.failed])).toContain('hx-post="/posts/41/showcases/3/publish"');
    expect(button([states.withdrawing])).toContain('Withdrawal pending');
    expect(button([badge({ showcaseStatus: 'draft' })])).toContain(
      'Publish on cooking-fit (draft)',
    );
    // After a click it looks again, only while something is under way: later each time.
    expect(button([states.pending], true)).toContain(
      'hx-get="/posts/41/publish?waited=4" hx-trigger="load delay:4s"',
    );
    expect(button([states.withdrawing], true, 4)).toContain(
      'hx-get="/posts/41/publish?waited=8" hx-trigger="load delay:8s"',
    );
    expect(button([states.pending], true, 32)).toContain('?waited=60" hx-trigger="load delay:60s"');
    expect(button([states.pending], true, 9e9)).toContain(
      '?waited=60" hx-trigger="load delay:60s"',
    );
    // At rest nothing is asked: not on a page as rendered, not once the entry has settled.
    expect(button([states.pending])).not.toContain('hx-get');
    const live = badge({ itemKey: KEY, intent: 'publish', status: 'published', live: true });
    for (const settled of [badge(), live, states.review, states.failed, states.none])
      expect(button([settled], true, 8)).not.toContain('hx-get');
  });

  it('lists the showcases in a small menu when there are several', () => {
    const menu = button([
      badge({ itemKey: KEY, intent: 'publish', status: 'published', live: true }),
      badge({ showcaseId: 4, slug: 'soups', itemKey: OTHER_KEY, intent: 'auto', status: 'failed' }),
    ]);
    expect(menu).toContain('<details class="menu publish" id="publish-41" data-state="failed">');
    expect(menu).toContain('hx-post="/posts/41/showcases/3/unpublish"');
    expect(menu).toContain('aria-checked="true"');
    expect(menu).toContain('hx-post="/posts/41/showcases/4/publish"');
    expect(menu).toContain('<span class="publish-state">Publishing failed</span>');
  });

  it('asks for the badges of a page of posts exactly once', async () => {
    const posts = [post(41), post(42, 6), post(43)];
    const showcases = fakeShowcases({ 41: [badge()], 43: [badge({ postId: 43 })] });
    const page = vi.fn(async () => ({ posts, next: 'older' }));
    const app = createApp({
      posts: {
        list: async () => posts,
        get: async (id: number) => posts.find((one) => one.id === id) ?? null,
        preview: async (id: number) => posts.find((one) => one.id === id) ?? null,
        neighbors: async () => ({ newer: null, older: null }),
        topics: async () => [],
        sites: async () => [],
      },
      channels: {
        list: async () => channels,
        get: async (id: number) => channels.find((c) => c.id === id),
      },
      sources: { get: () => ({ label: 'Telegram', contentTypes: ['text'] }) },
      feed: { page },
      sections: { list: async () => [] },
      categories: { list: async () => [] },
      prompts: { list: async () => [] },
      llms: { list: () => [] },
      settings: { get: async () => null },
      showcases,
      publicUrl: null,
    } as unknown as WebDeps);
    const pages = [
      '/',
      '/feed/posts?cursor=2026-12-01T00:00:00.000Z_5',
      '/channels/5',
      '/channels/5/posts?cursor=older',
    ];
    for (const path of pages) {
      showcases.badges.mockClear();
      const html = await (await app.request(path)).text();
      expect(showcases.badges, path).toHaveBeenCalledExactlyOnceWith([41, 42, 43]);
      expect(html.match(/class="publish"/gu), path).toHaveLength(2);
      expect(html).toContain('id="publish-41"');
      expect(html).not.toContain('id="publish-42"');
    }
    for (const path of ['/posts/41', '/posts/41/view', '/posts/41/card', '/posts/41/publish']) {
      showcases.badges.mockClear();
      const html = await (await app.request(path)).text();
      expect(showcases.badges, path).toHaveBeenCalledExactlyOnceWith([41]);
      expect(html.match(/class="publish"/gu), path).toHaveLength(1);
    }
    showcases.badges.mockClear();
    expect(await (await app.request('/posts/42/card')).text()).not.toContain('publish');
    expect(showcases.badges).toHaveBeenCalledExactlyOnceWith([42]);
  });

  it('publishes and unpublishes from the button and answers with its new state', async () => {
    const { send, showcases } = setup();
    showcases.badges.mockResolvedValue(
      new Map([[41, [badge({ itemKey: KEY, intent: 'publish', status: 'pending', dirty: true })]]]),
    );
    const published = await (await send('/posts/41/showcases/3/publish')).text();
    expect(showcases.publish).toHaveBeenCalledExactlyOnceWith(3, 41);
    expect(showcases.badges).toHaveBeenCalledExactlyOnceWith([41]);
    expect(published).toContain('data-state="pending"');
    expect(published).toContain('hx-get="/posts/41/publish?waited=4" hx-trigger="load delay:4s"');
    await send('/posts/41/showcases/3/unpublish', { key: KEY });
    expect(showcases.unpublish).toHaveBeenCalledExactlyOnceWith(3, KEY);
    expect((await send('/posts/41/showcases/3/unpublish', { key: '../x' })).status).toBe(400);
    expect(showcases.unpublish).toHaveBeenCalledTimes(1);
  });

  it('keeps looking while the entry is pending, once per look, and stops when it has settled', async () => {
    const { html, showcases } = setup();
    const pending = badge({ itemKey: KEY, intent: 'publish', status: 'pending', dirty: true });
    showcases.badges.mockResolvedValue(new Map([[41, [pending]]]));
    // Each look answers with the next one, as long as the publisher is not done.
    let next = '/posts/41/publish?waited=4';
    const waits: string[] = [];
    for (let look = 0; look < 6; look++) {
      showcases.badges.mockClear();
      const answer = await html(next);
      expect(showcases.badges).toHaveBeenCalledExactlyOnceWith([41]);
      expect(answer).toContain('data-state="pending"');
      const [, url, wait] = /hx-get="([^"]+)" hx-trigger="load delay:(\d+)s"/u.exec(answer) ?? [];
      expect(url, answer).toBeDefined();
      next = url!;
      waits.push(wait!);
    }
    expect(waits).toEqual(['8', '16', '32', '60', '60', '60']);
    // Published: the button is at rest and asks nothing more.
    showcases.badges.mockResolvedValue(
      new Map([[41, [{ ...pending, status: 'published', live: true, dirty: false }]]]),
    );
    showcases.badges.mockClear();
    const settled = await html(next);
    expect(showcases.badges).toHaveBeenCalledTimes(1);
    expect(settled).toContain('data-state="published"');
    expect(settled).not.toContain('hx-get');
    expect(settled).not.toContain('hx-trigger');
    // Whatever the address says, a look is never sooner than the first.
    showcases.badges.mockResolvedValue(new Map([[41, [pending]]]));
    for (const query of ['', '?waited=-5', '?waited=x', '?waited=0.001'])
      expect(await html(`/posts/41/publish${query}`), query).toContain('load delay:4s');
  });
});

function channelApp(linked: { id: number; slug: string }[], impact = { items: 0, showcases: 0 }) {
  const showcases = fakeShowcases();
  showcases.ofChannel.mockResolvedValue(linked);
  showcases.channelImpact.mockResolvedValue(impact);
  const app = createApp({
    posts: { topics: async () => [{ id: 7, title: 'Soups', count: 2 }] },
    channels: { get: async () => channels[0] },
    sources: { get: () => ({ label: 'Telegram', contentTypes: ['text'] }) },
    feed: { page: async () => ({ posts: [], next: null }) },
    sections: { list: async () => [] },
    categories: { list: async () => [] },
    prompts: { list: async () => [] },
    llms: { list: () => [] },
    settings: { get: async () => null },
    showcases,
    publicUrl: null,
  } as unknown as WebDeps);
  return { showcases, page: async () => (await app.request('/channels/5?topic=7')).text() };
}

describe('a channel and its showcases', () => {
  it('offers a new showcase from the channel beside Prompts, outside the options menu', async () => {
    const { page, showcases } = channelApp([]);
    const html = await page();
    expect(showcases.ofChannel).toHaveBeenCalledExactlyOnceWith(5);
    expect(html).toContain('hx-get="/showcases/new?channel=5" hx-include="#topics"');
    expect(html.indexOf('data-open="prompts-dialog"')).toBeLessThan(
      html.indexOf('/showcases/new?channel=5'),
    );
    expect(html.indexOf('/showcases/new?channel=5')).toBeLessThan(
      html.indexOf('hx-delete="/channels/5"'),
    );
    // Nothing published from it: the delete confirmation says nothing about showcases.
    expect(html).toContain('hx-confirm="Delete Kitchen &lt;forum&gt; and its posts?"');
    // No posts on the page: no badge query at all.
    expect(showcases.badges).not.toHaveBeenCalled();
  });

  it('links to its showcase, or lists them when there are several', async () => {
    const one = await channelApp([
      { id: 3, slug: 'cooking-fit' },
      { id: 3, slug: 'cooking-fit' },
    ]).page();
    expect(one).toContain(
      '<a class="icon-btn accent" href="/showcases/3" data-tip="Showcase cooking-fit"',
    );
    expect(one).not.toContain('/showcases/new');
    const several = await channelApp([
      { id: 3, slug: 'cooking-fit' },
      { id: 4, slug: 'soups' },
    ]).page();
    expect(several).toContain('<a role="menuitem" href="/showcases/3">cooking-fit</a>');
    expect(several).toContain('<a role="menuitem" href="/showcases/4">soups</a>');
  });

  it('names what deleting the channel withdraws, only when it withdraws something', async () => {
    const { page, showcases } = channelApp([{ id: 3, slug: 'cooking-fit' }], {
      items: 12,
      showcases: 2,
    });
    expect(await page()).toContain(
      'hx-confirm="Delete Kitchen &lt;forum&gt; and its posts? This withdraws 12 live showcase entries from 2 showcases."',
    );
    expect(showcases.channelImpact).toHaveBeenCalledExactlyOnceWith(5);
    const single = channelApp([{ id: 3, slug: 'cooking-fit' }], { items: 1, showcases: 1 });
    expect(await single.page()).toContain('This withdraws 1 live showcase entry from 1 showcase.');
  });
});

const job = (fields: Partial<PublishingJob>): PublishingJob => ({
  ...item({ live: false, status: 'pending', dirty: true }),
  showcaseSlug: 'cooking-fit',
  state: 'queued',
  ...fields,
});
describe('jobs → publishing', () => {
  const jobs = [
    job({
      itemKey: 'aaaaaaaaaaaaaaaa',
      state: 'running',
      running: true,
      attempts: 1,
      title: 'Now <running>',
    }),
    job({ itemKey: 'bbbbbbbbbbbbbbbb', state: 'queued' }),
    job({
      itemKey: 'cccccccccccccccc',
      state: 'retrying',
      attempts: 2,
      error: 'Timed out',
      retryAt: at,
    }),
    job({
      itemKey: 'dddddddddddddddd',
      state: 'failed',
      status: 'failed',
      error: 'Bad image',
      dirty: false,
    }),
    job({
      itemKey: 'eeeeeeeeeeeeeeee',
      state: 'review',
      status: 'review',
      skipReason: 'Not a recipe',
      dirty: false,
      postId: null,
    }),
  ];

  it('lists what the publisher works on, with reasons, attempts and retry times', async () => {
    const { html, showcases } = setup();
    showcases.jobs.mockResolvedValue(jobs);
    const page = await html('/jobs/publishing');
    expect(page).toContain('<a href="/jobs/publishing" aria-current="page">Publishing</a>');
    expect(page).toContain('<a href="/jobs">Active</a>');
    expect(page).toContain('1 running · 1 queued · 1 retrying · 1 failed · 1 review');
    expect(page).toContain('data-tip="Run 1"><span class="spinner"></span>Publishing</span>');
    expect(page).toContain('<a class="job-title" href="/posts/41">Now &lt;running&gt;</a>');
    expect(page).toContain('data-tip="Timed out">Retry 3</span>');
    expect(page).toContain('data-tip="Next run"><time datetime="2026-12-20T10:00:00.000Z">');
    expect(page).toContain('data-tip="Bad image">Failed</span>');
    expect(page).toContain('data-tip="Not a recipe">Needs review</span>');
    expect(page).toContain('href="/showcases/3?status=review">cooking-fit</a>');
    expect(page).toContain('hx-post="/jobs/publishing/retry"');
    expect(page).toContain('data-tip="Retry 1 failed"');
    expect(page).toContain('every 5s [document.visibilityState');
    // The other tabs lead here too.
    showcases.jobs.mockResolvedValue([]);
    const idle = await html('/jobs/publishing/board');
    expect(idle).toContain('Nothing is being published');
    expect(idle).toContain('every 30s');
    expect(idle).not.toContain('hx-post="/jobs/publishing/retry"');
    expect(idle).not.toContain('<html');
  });

  it('retries failed entries and shows why the publisher is paused', async () => {
    const { send, showcases, html } = setup();
    await send('/jobs/publishing/retry');
    expect(showcases.retryFailed).toHaveBeenCalledExactlyOnceWith();
    showcases.stats.mockReturnValue({
      ...idleStats,
      paused: {
        reason: 'unreachable',
        message: 'The showcase did not answer',
        until: Date.UTC(2026, 11, 20, 10, 5),
      },
    });
    const paused = await html('/jobs/publishing');
    expect(paused).toContain('Paused: unreachable');
    expect(paused).toContain('The showcase did not answer\nTries again at 10:05 UTC');
    expect(paused).toContain('hx-post="/jobs/publishing/resume"');
    await send('/jobs/publishing/resume');
    expect(showcases.retryPublishing).toHaveBeenCalledTimes(1);
    // Paused by the switch: resuming is a setting, not a retry.
    showcases.stats.mockReturnValue({
      ...idleStats,
      paused: { reason: 'off', message: 'Publishing is paused', until: null },
    });
    const off = await html('/jobs/publishing');
    expect(off).toContain('Publishing paused');
    expect(off).toContain('href="/admin"');
    expect(off).not.toContain('/jobs/publishing/resume');
  });
});

/**
 * The `settings` table in memory, as `SettingsStore` asks for it through the driver: what it holds
 * and the statements it ran, each as its verb and the key it names.
 */
function settingsTable() {
  const rows = new Map<string, string>();
  const statements: string[] = [];
  const unsafe = async (query: string, parameters: string[] = []) => {
    const [verb] = query.split(' ');
    const [key = '', value = ''] = parameters;
    statements.push(`${verb} ${key}`.trim());
    if (verb === 'select') return [...rows].map(([name, sealed]) => ({ key: name, value: sealed }));
    if (verb === 'insert') rows.set(key, value);
    else if (verb === 'delete') rows.delete(key);
    else throw new Error(`Unexpected statement: ${query}`);
    return [];
  };
  const sql = Object.assign(vi.fn(), { reserve: async () => ({ unsafe, release: vi.fn() }) });
  return { sql: sql as unknown as Sql, rows, statements };
}

describe('admin → integrations → showcase', () => {
  it('lists the showcase settings with the publisher state and a Test button', async () => {
    const { html } = setup();
    const page = await html('/admin');
    expect(page).toContain('<h3>Showcase</h3>');
    expect(page).toContain('hx-post="/admin/settings/showcase_url"');
    expect(page).toContain('hx-post="/admin/settings/showcase_ingest_key"');
    // The global switch.
    expect(page).toContain('<select id="showcase_publishing" name="value" required="">');
    expect(page).toContain('<option value="paused">Paused</option>');
    expect(page).toContain('hx-post="/admin/showcase/test"');
    expect(page).toContain('<span class="dot on"></span>');
  });

  it('tests the connection: domain, routing and contract, or the reason it failed', async () => {
    const { send, showcases } = setup();
    const ok = await (await send('/admin/showcase/test')).text();
    expect(showcases.testConnection).toHaveBeenCalledTimes(1);
    expect(ok).toContain('>example.page</span>');
    expect(ok).toContain('Subdomain routing');
    expect(ok).toContain('Contract compatible');
    showcases.testConnection.mockResolvedValueOnce({
      baseDomain: 'x.vercel.app',
      contract: { min: 2, max: 3 },
      archetypes: [],
      mediaBaseUrl: '',
      assetUpload: 'presigned',
      routing: 'path' as never,
      compatible: false,
    });
    const old = await (await send('/admin/showcase/test')).text();
    expect(old).toContain('Path routing');
    expect(old).toContain('data-tip="The public app accepts contract 2–3">Contract mismatch');
    showcases.testConnection.mockRejectedValueOnce(
      new UserError('The showcase refused the <ingest> key'),
    );
    const failed = await send('/admin/showcase/test');
    expect(failed.status).toBe(200);
    expect(await failed.text()).toContain(
      'data-tip="The showcase refused the &lt;ingest&gt; key">Test failed',
    );
  });

  it('forgets the ingest key when the URL moves to another origin, and shows it as missing', async () => {
    const table = settingsTable();
    const store = new SettingsStore(table.sql, new SecretBox('unit-test'));
    const changes: string[] = [];
    store.onChange((key) => changes.push(key));
    const { deps } = setup();
    const app = createApp({
      ...deps,
      settings: store,
      monitor: { retryFailed: vi.fn() },
      llms: { ...deps.llms, forgetModels: vi.fn() },
    } as unknown as WebDeps);
    const request = (key: string, method: string, value?: string) =>
      app.request(`/admin/settings/${key}`, {
        method,
        headers: { 'HX-Request': 'true', 'content-type': 'application/x-www-form-urlencoded' },
        ...(value === undefined ? {} : { body: new URLSearchParams({ value }).toString() }),
      });
    const save = (key: string, value: string) => request(key, 'POST', value);
    const keyRow = /<form id="setting-showcase_ingest_key"[^>]*>[\s\S]*?<\/form>/u;
    const KEY_MISSING = 'placeholder="Not set"';

    // The key may be entered before the address it is for.
    await save('showcase_ingest_key', 'first-key');
    const first = await save('showcase_url', 'https://ingest.example.page/api/');
    expect(await first.text()).not.toContain('setting-showcase_ingest_key');
    expect(first.headers.get('HX-Trigger')).toBeNull();
    expect(await store.get('showcase_ingest_key')).toBe('first-key');

    // The same origin, whatever the path or the spelling of it: the key stays.
    for (const url of [
      'https://ingest.example.page/v2',
      'https://ingest.example.page',
      'https://INGEST.example.page:443/api',
    ]) {
      const kept = await save('showcase_url', url);
      expect(await kept.text(), url).not.toContain('setting-showcase_ingest_key');
      expect(await store.get('showcase_ingest_key'), url).toBe('first-key');
    }
    expect(table.statements.filter((statement) => statement.startsWith('delete'))).toEqual([]);

    // Another host, scheme or port is another server: it never gets the key of the last one.
    for (const url of [
      'https://evil.example/api',
      'http://evil.example/api',
      'https://evil.example:8443/api',
      'https://ingest.example.page.evil.example',
    ]) {
      await save('showcase_ingest_key', 'a-key');
      table.statements.length = 0;
      const moved = await save('showcase_url', url);
      expect(await store.get('showcase_ingest_key'), url).toBeNull();
      expect(await store.isStored('showcase_ingest_key'), url).toBe(false);
      expect(await store.get('showcase_url'), url).toBe(url);
      // Forgotten before the new address is written: no reader finds the two together.
      expect(table.statements.filter((statement) => !statement.startsWith('select'))).toEqual([
        'delete showcase_ingest_key',
        'insert showcase_url',
      ]);
      // The key's row is replaced where it stands, as not set, and a toast says why.
      const answer = await moved.text();
      const row = keyRow.exec(answer)?.[0] ?? '';
      expect(row, url).toContain('hx-swap-oob="outerHTML"');
      expect(row, url).toContain(KEY_MISSING);
      expect(row).not.toContain('aria-label="Clear Ingest key"');
      expect(moved.headers.get('HX-Trigger')).toContain('Ingest key cleared');
    }
    expect(table.rows.has('showcase_ingest_key')).toBe(false);
    expect(changes.slice(-2)).toEqual(['showcase_ingest_key', 'showcase_url']);

    // A key entered after the move belongs to the new address, and the page says it is saved.
    const entered = await save('showcase_ingest_key', 'second-key');
    expect(await entered.text()).toContain('placeholder="••••••••"');
    expect(await store.get('showcase_ingest_key')).toBe('second-key');
    // Clearing the address unbinds the key as well: the next address is not the one it was for.
    const cleared = await request('showcase_url', 'DELETE');
    expect(keyRow.exec(await cleared.text())?.[0]).toContain(KEY_MISSING);
    expect(await store.get('showcase_url')).toBeNull();
    expect(await store.get('showcase_ingest_key')).toBeNull();
    // Other settings clear nothing.
    await save('showcase_ingest_key', 'third-key');
    await save('media_ingest_url', 'https://mi.example');
    await save('media_ingest_url', 'https://other.example');
    await save('showcase_publishing', 'paused');
    expect(await store.get('showcase_ingest_key')).toBe('third-key');
    // Nothing is stored in the clear.
    expect([...table.rows.values()].join(' ')).not.toContain('third-key');
  });

  it('shows a pause and resumes a publisher that paused itself', async () => {
    const { send, showcases, settings, html } = setup();
    // The switch shows at once, before the publisher has noticed it.
    settings.showcase_publishing = 'paused';
    const off = await html('/admin/showcase');
    expect(off).toContain('Publishing paused');
    expect(off).toContain('<span class="dot error"></span>');
    expect(off).not.toContain('hx-post="/admin/showcase/resume"');
    settings.showcase_publishing = 'on';
    showcases.stats.mockReturnValue({
      ...idleStats,
      paused: {
        reason: 'unauthorized',
        message: 'The showcase refused the ingest key',
        until: null,
      },
    });
    expect(await html('/admin/showcase')).toContain('hx-post="/admin/showcase/resume"');
    showcases.stats.mockReturnValue(idleStats);
    const resumed = await (await send('/admin/showcase/resume')).text();
    expect(showcases.retryPublishing).toHaveBeenCalledTimes(1);
    expect(resumed).toContain('>Publishing</span>');
  });
});
