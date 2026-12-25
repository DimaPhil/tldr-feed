import { CONTRACT_FIXTURES } from '@tldr-feed/showcase-contract/fixtures';
import type { ShowcaseConfigV1 } from '@tldr-feed/showcase-contract';
import { describe, expect, it, vi } from 'vitest';
import type { DraftClaim, DraftEvidence, SamplePost } from '../../src/domain/showcase.js';
import { TransientError } from '../../src/lib/errors.js';
import {
  MAX_REPAIRS,
  ShowcaseDrafter,
  checkDraft,
  draftInput,
} from '../../src/showcase/config-drafter.js';
import { presetConfig } from '../../src/showcase/preset-config.js';
import { ScriptedLlm } from '../support/showcase-sim.js';

const cookbook = CONTRACT_FIXTURES[1]!.configs.cookbook!;

const sample = (postId: number, fields: Partial<SamplePost> = {}): SamplePost => ({
  postId,
  channelId: 4,
  topicId: 7,
  categoryIds: [3],
  contentTypes: ['video', 'text'],
  hasArticle: true,
  chars: 900,
  excluded: [],
  member: true,
  title: `Recipe ${postId}`,
  excerpt: 'Mix and fry.',
  publishedAt: new Date('2026-12-05T07:30:00Z'),
  ...fields,
});

const evidence: DraftEvidence = {
  slug: 'cooking',
  channels: [{ id: 4, title: 'Cooking Fit', provider: 'telegram', handle: '@cookingfit' }],
  topics: [
    { channelId: 4, topicId: 7, title: 'Завтраки', posts: 31, source: true },
    { channelId: 4, topicId: 8, title: 'Offtopic', posts: 4, source: false },
  ],
  categories: [
    { id: 3, name: 'Breakfast', description: 'Morning meals' },
    { id: 4, name: 'Dinner', description: '' },
  ],
  samples: [
    ...Array.from({ length: 14 }, (_, index) => sample(index + 1)),
    sample(50, { categoryIds: [], hasArticle: false, chars: 20 }),
  ],
};

const claim: DraftClaim = {
  id: 9,
  showcaseId: 2,
  brief: 'A warm cookbook',
  baseRevision: null,
  provider: 'codex',
  model: 'astra-6',
  claimToken: 1,
  attempts: 1,
};

/** The fixture's cookbook, as an agent would answer: valid, and asking for more than it may. */
function proposal(change: (config: ShowcaseConfigV1) => void = () => {}): string {
  const config = structuredClone(cookbook);
  config.pipeline.publish.rules = { topicDeny: [8], categoryAny: [3, 4], requireArticle: true };
  config.site.indexable = true;
  change(config);
  return `Here is the configuration.\n\`\`\`json\n${JSON.stringify(config)}\n\`\`\``;
}

function harness(
  status: 'draft' | 'live' = 'draft',
  current: ShowcaseConfigV1 | null = presetConfig('Cooking'),
) {
  const llm = new ScriptedLlm();
  const repo = {
    draftEvidence: vi.fn(async () => evidence),
    config: vi.fn(async () =>
      current
        ? {
            showcaseId: 2,
            revision: 1,
            origin: 'user' as const,
            note: null,
            createdAt: new Date(),
            config: current,
          }
        : null,
    ),
    get: vi.fn(async () => ({ status }) as never),
    renewDraft: vi.fn(async () => true),
    completeDraft: vi.fn(
      async (_claim: DraftClaim, _revision: { config: unknown; note: string | null }) => 2,
    ),
    failDraft: vi.fn(async (_claim: DraftClaim, _error: string) => {}),
    retryDraftLater: vi.fn(async () => {}),
    addItems: vi.fn(async (_id: number, postIds: number[]) => postIds.length),
  };
  const drafter = new ShowcaseDrafter(repo, { get: () => llm } as never);
  const signal = new AbortController().signal;
  return { llm, repo, drafter, signal };
}

describe('ShowcaseDrafter', () => {
  it('tells the agent what the sources hold and what it may choose from', async () => {
    const { llm, drafter, signal } = harness();
    llm.answers = [proposal()];
    expect(await drafter.run(claim, signal)).toBe(true);
    const [{ system, prompt }] = llm.calls as [{ system: string; prompt: string }];
    expect(system).toContain('never contains HTML, CSS, JavaScript');
    for (const part of [
      'cookbook:',
      'terracotta',
      'playfair',
      'trackRail',
      'WCAG AA',
      '"syncOnReanalysis"',
    ])
      expect(system).toContain(part);
    expect(prompt).toContain('Subdomain: cooking');
    expect(prompt).toContain('- channel 4: Cooking Fit (telegram, @cookingfit)');
    expect(prompt).toContain('- topic 7 of channel 4: Завтраки (31 posts, a source of this site)');
    expect(prompt).toContain('- category 3: Breakfast — Morning meals');
    expect(prompt).toContain('### Recipe 1');
    expect(prompt).toContain('Brief\n\nA warm cookbook');
    // A new draft is not shown the starting configuration; a refinement is (see below).
    expect(prompt).not.toContain('Current configuration');
    expect(draftInput({ ...evidence, topics: [], samples: [] }, '  ', null)).toContain(
      'No brief: choose what fits the sources.',
    );
  });

  it('saves a valid answer as a draft, with what an agent must not decide left as it was', async () => {
    const { llm, repo, drafter, signal } = harness();
    llm.answers = [proposal()];
    expect(await drafter.run(claim, signal)).toBe(true);
    expect(llm.calls).toHaveLength(1);
    expect(repo.completeDraft).toHaveBeenCalledTimes(1);
    const [, saved] = repo.completeDraft.mock.calls[0]!;
    expect(saved).toMatchObject({ origin: 'agent', schemaVersion: 1, note: 'A warm cookbook' });
    const config = saved.config as ShowcaseConfigV1;
    expect(config.site).toMatchObject({ name: 'Cooking Fit', archetype: { id: 'cookbook' } });
    // The agent asked for automatic publishing, indexing and its own logo and model.
    expect(config.pipeline.publish).toMatchObject({ mode: 'manual', requireFit: true });
    expect(config.pipeline.publish.autoSince).toBeUndefined();
    expect(config.site).toMatchObject({ indexable: false, logo: null });
    expect(config.pipeline.extraction).toMatchObject({ provider: 'codex', model: 'astra-6' });
    // The draft site previews with up to ten of the sampled posts that pass its rules.
    expect(repo.addItems).toHaveBeenCalledWith(2, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'auto', 10);
  });

  it('asks the agent to correct what cannot be saved, naming each problem', async () => {
    const { llm, repo, drafter, signal } = harness();
    llm.answers = [
      'I would rather describe it in words.',
      proposal((config) => {
        config.site.theme.color.muted = '#f4e7dd';
        config.pipeline.defaultTrackId = 'desserts';
        config.pipeline.mapping.push({ when: { topicIds: [99], channelId: 5 }, trackId: 'mains' });
        config.pipeline.publish.rules.categoryDeny = [77];
      }),
      proposal(),
    ];
    expect(await drafter.run(claim, signal)).toBe(true);
    expect(llm.calls).toHaveLength(3);
    expect(repo.renewDraft).toHaveBeenCalledTimes(2);
    expect(llm.calls[1]!.prompt).toContain('Your previous answer:\nI would rather describe it');
    expect(llm.calls[1]!.prompt).toContain('- answer: answer with one JSON object');
    const repair = llm.calls[2]!.prompt;
    expect(repair.startsWith(llm.calls[0]!.prompt)).toBe(true);
    expect(repair).toMatch(
      /- site\.theme\.color\.muted: muted #f4e7dd on bg .* WCAG AA needs 4\.5/,
    );
    expect(repair).toContain('- pipeline.defaultTrackId: track "desserts" does not exist');
    expect(repair).toContain(
      '- pipeline.mapping.1.when.topicIds: topic 99 is not among the sources',
    );
    expect(repair).toContain(
      '- pipeline.mapping.1.when.channelId: channel 5 is not among the sources',
    );
    expect(repair).toContain(
      '- pipeline.publish.rules.categoryDeny: category 77 is not among the sources',
    );
    expect(repair).not.toContain('answer with one JSON object');
    expect(repo.completeDraft).toHaveBeenCalledTimes(1);
    expect(repo.failDraft).not.toHaveBeenCalled();
  });

  it('gives up after three corrections and saves nothing', async () => {
    const { llm, repo, drafter, signal } = harness();
    const bad = proposal((config) => {
      config.site.home = [{ type: 'trackRail', trackId: 'nowhere', limit: 3 }];
    });
    llm.answers = Array.from({ length: MAX_REPAIRS + 2 }, () => bad);
    expect(await drafter.run(claim, signal)).toBe(false);
    expect(llm.calls).toHaveLength(MAX_REPAIRS + 1);
    expect(repo.completeDraft).not.toHaveBeenCalled();
    expect(repo.addItems).not.toHaveBeenCalled();
    expect(repo.failDraft.mock.calls[0]![1]).toMatch(
      /still has problems after 3 corrections:\n- site\.home\.0\.trackId: track "nowhere" does not exist/,
    );
  });

  it('refines the current configuration, keeps its publishing mode, and publishes nothing on a live site', async () => {
    const current = structuredClone(cookbook);
    current.site.logo = { sha256: 'b'.repeat(64), ext: 'png', width: 64, height: 64 };
    const { llm, repo, drafter, signal } = harness('live', current);
    llm.answers = [
      proposal((config) => {
        config.site.tagline = 'Быстро и сытно';
        config.site.logo = null;
        config.pipeline.publish.mode = 'manual';
      }),
    ];
    const refine = { ...claim, baseRevision: 1, brief: 'A shorter tagline' };
    expect(await drafter.run(refine, signal)).toBe(true);
    expect(repo.config).toHaveBeenCalledWith(2, 1);
    expect(llm.calls[0]!.prompt).toContain(
      'Current configuration (change only what the brief asks for):',
    );
    const config = repo.completeDraft.mock.calls[0]![1].config as ShowcaseConfigV1;
    expect(config.site).toMatchObject({
      tagline: 'Быстро и сытно',
      indexable: true,
      logo: current.site.logo,
    });
    expect(config.pipeline.publish).toMatchObject({
      mode: 'auto',
      autoSince: '2026-12-01T00:00:00Z',
    });
    expect(repo.addItems).not.toHaveBeenCalled();
  });

  it('never lets the agent widen the links to sources', async () => {
    type Links = ShowcaseConfigV1['site']['item']['sourceLinks'];
    const answering = (links: Links) =>
      proposal((config) => {
        config.site.item.sourceLinks = links;
      });
    const saved = async (stored: Links | null, answer: Links, baseRevision: number | null) => {
      const current = stored === null ? null : presetConfig('Cooking');
      if (current && stored) current.site.item.sourceLinks = stored;
      const { llm, repo, drafter, signal } = harness('live', current);
      llm.answers = [answering(answer)];
      expect(await drafter.run({ ...claim, baseRevision }, signal)).toBe(true);
      return (repo.completeDraft.mock.calls[0]![1].config as ShowcaseConfigV1).site.item
        .sourceLinks;
    };
    // A new draft links to public YouTube videos at most, and to less when the operator said so.
    expect(await saved(null, 'all', null)).toBe('public-youtube');
    expect(await saved('public-youtube', 'all', null)).toBe('public-youtube');
    expect(await saved('all', 'all', null)).toBe('public-youtube');
    expect(await saved('none', 'all', null)).toBe('none');
    expect(await saved('none', 'public-youtube', null)).toBe('none');
    expect(await saved('public-youtube', 'none', null)).toBe('none');
    // A refinement keeps what its base says, whatever the agent answers.
    expect(await saved('none', 'all', 1)).toBe('none');
    expect(await saved('public-youtube', 'all', 1)).toBe('public-youtube');
    expect(await saved('all', 'none', 1)).toBe('all');
    // The same rule, straight from the check.
    const agent = { provider: 'codex', model: 'm' };
    const all = structuredClone(cookbook);
    all.site.item.sourceLinks = 'all';
    expect(checkDraft(all, evidence, null, agent)).toMatchObject({
      ok: true,
      config: { site: { item: { sourceLinks: 'public-youtube' } } },
    });
  });

  it('retries when the agent is busy, fails for good otherwise, and stops when its claim is lost', async () => {
    const busy = harness();
    busy.llm.answers = [new TransientError('agent busy')];
    expect(await busy.drafter.run(claim, busy.signal)).toBe(false);
    expect(busy.repo.retryDraftLater).toHaveBeenCalledWith(claim, 'agent busy', 60_000);
    busy.llm.answers = [new TransientError('agent busy')];
    await busy.drafter.run({ ...claim, attempts: 4 }, busy.signal);
    expect(busy.repo.failDraft).toHaveBeenCalledWith({ ...claim, attempts: 4 }, 'agent busy');

    const broken = harness();
    broken.llm.answers = [new Error('Unknown model')];
    await broken.drafter.run(claim, broken.signal);
    expect(broken.repo.failDraft).toHaveBeenCalledWith(claim, 'Unknown model');

    const lost = harness();
    lost.repo.renewDraft.mockResolvedValue(false);
    lost.llm.answers = ['{}', proposal()];
    expect(await lost.drafter.run(claim, lost.signal)).toBe(false);
    expect(lost.llm.calls).toHaveLength(1);
    expect(lost.repo.completeDraft).not.toHaveBeenCalled();

    const stopping = harness();
    const abort = new AbortController();
    abort.abort();
    stopping.llm.answers = [new Error('aborted')];
    await stopping.drafter.run(claim, abort.signal);
    expect(stopping.repo.retryDraftLater).toHaveBeenCalledWith(claim, null, 0);
  });

  it('checks an answer’s shape before anything else', () => {
    const agent = { provider: 'codex', model: 'm' };
    expect(checkDraft(null, evidence, null, agent)).toEqual({
      ok: false,
      issues: [{ path: '', message: 'answer with one JSON object' }],
    });
    const html = structuredClone(cookbook) as unknown as Record<string, unknown>;
    html.css = 'body { display: none }';
    const refused = checkDraft(html, evidence, null, agent);
    expect(refused).toMatchObject({ ok: false, issues: [{ path: '' }] });
    const { schemaVersion: _version, ...unversioned } = structuredClone(cookbook);
    expect(checkDraft(unversioned, evidence, null, agent)).toMatchObject({
      ok: true,
      config: { schemaVersion: 1, pipeline: { publish: { mode: 'manual' } } },
    });
  });
});
