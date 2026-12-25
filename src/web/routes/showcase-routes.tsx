import { ARCHETYPE_IDS, type ShowcaseConfigV1, slugProblem } from '@tldr-feed/showcase-contract';
import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { UserError } from '../../lib/errors.js';
import { isHttpUrl } from '../../lib/links.js';
import type { SaveResult, ShowcaseDetail } from '../../showcase/showcase-service.js';
import type { WebDeps } from '../deps.js';
import { found, intParam, renderPage, toast } from '../http-helpers.js';
import { llmOptions } from '../llm-options.js';
import {
  type FormBody,
  designFromForm,
  field,
  fieldFile,
  overridesFromForm,
  rulesFromForm,
  sourcesFromForm,
} from '../showcase-forms.js';
import { PublishButton } from '../views/components/publish-button.js';
import {
  AgentCard,
  DesignTab,
  type DesignTabProps,
  DraftStatus,
  type SaveFeedback,
} from '../views/components/showcase-design.js';
import {
  ITEM_FILTERS,
  ItemDialog,
  type ItemFilterId,
  ItemRow,
  ItemRows,
  ItemsTab,
} from '../views/components/showcase-items.js';
import { RulesTab, type RulesTabProps } from '../views/components/showcase-rules.js';
import { type SourceChoice, TopicOptions } from '../views/components/showcase-sources.js';
import {
  BackfillResult,
  PreviewLink,
  ShowcaseHeader,
  ShowcasePage,
  VerifyResult,
} from '../views/pages/showcase-page.js';
import { NewShowcaseDialog, ShowcasesPage, SlugFeedback } from '../views/pages/showcases-page.js';

/** Entries per page of the Items tab. */
const ITEMS_PAGE = 50;

const body = (c: Context): Promise<FormBody> => c.req.parseBody({ all: true });

/** What kept a configuration from being saved; null when it was. */
const feedbackOf = (result: SaveResult): SaveFeedback | null =>
  result.saved ? null : 'issues' in result ? { issues: result.issues } : { impact: result.impact };

const itemFilter = (value: string | undefined): ItemFilterId =>
  ITEM_FILTERS.find(([id]) => id === value)?.[0] ?? '';

/** A day as a date field sends it; `end` makes it the day's last instant. */
function day(value: string, end = false): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return undefined;
  const date = new Date(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

const saveOptions = (form: FormBody) => ({ confirmImpact: field(form, 'confirmImpact') !== '' });

/** The posts a backfill form asks for: a date range, a topic and a limit, all optional. */
const backfillFilter = (form: FormBody) => {
  const since = day(field(form, 'since'));
  const until = day(field(form, 'until'), true);
  const topicId = Number(field(form, 'topic'));
  const limit = Number(field(form, 'limit'));
  return {
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(Number.isSafeInteger(topicId) && topicId > 0 ? { topicId } : {}),
    ...(Number.isSafeInteger(limit) && limit > 0 ? { limit } : {}),
  };
};

const itemKey = (c: Context): string => {
  const key = c.req.param('key') ?? '';
  if (!/^[0-9a-f]{16}$/u.test(key)) throw new HTTPException(404);
  return key;
};

/** The showcase pages: the list, one showcase's tabs, and every action on it and its entries. */
export function showcaseRoutes(deps: WebDeps): Hono {
  const app = new Hono();
  const { showcases } = deps;

  /** The agent a draft is offered with: the one the global text prompt uses. */
  const suggestedAgent = async () => {
    const prompt = (await deps.prompts.list(null)).find((item) => item.contentType === 'text');
    return prompt ? { provider: prompt.provider, model: prompt.model } : null;
  };

  app.get('/showcases', async (c) =>
    renderPage(c, <ShowcasesPage showcases={await showcases.list()} />),
  );

  /** The New dialog, started from a channel (and its active topic) when one is named. */
  app.get('/showcases/new', async (c) => {
    const channelId = Number(c.req.query('channel'));
    const topicId = Number(c.req.query('topic')) || null;
    const from = Number.isSafeInteger(channelId) && channelId > 0 ? channelId : null;
    const [channels, llmProviders, suggested, topics] = await Promise.all([
      deps.channels.list(),
      llmOptions(deps.llms),
      suggestedAgent(),
      from === null ? [] : deps.posts.topics(from),
    ]);
    const source: SourceChoice = { channelId: from, topicId, topics };
    return c.html(
      <NewShowcaseDialog
        channels={channels}
        sources={[source]}
        llmProviders={llmProviders}
        suggested={suggested}
      />,
    );
  });

  app.get('/showcases/slug', (c) => {
    const slug = (c.req.query('slug') ?? '').trim().toLowerCase();
    return c.html(<SlugFeedback slug={slug} problem={slug ? slugProblem(slug) : null} />);
  });

  /** The topic choices of the channel a source row was set to (its field is the only parameter). */
  app.get('/showcases/topics', async (c) => {
    const [, value] = Object.entries(c.req.query()).find(([key]) => key.endsWith('channel')) ?? [];
    const channelId = Number(value);
    const topics =
      Number.isSafeInteger(channelId) && channelId > 0 ? await deps.posts.topics(channelId) : [];
    return c.html(<TopicOptions topics={topics} />);
  });

  app.post('/showcases', async (c) => {
    const form = await body(c);
    const slug = field(form, 'slug').toLowerCase();
    const problem = slugProblem(slug);
    if (problem)
      throw new UserError(
        problem === 'reserved'
          ? `“${slug}” is a reserved name`
          : 'A subdomain is 3–32 lowercase letters, digits or hyphens, with no hyphen first or last',
      );
    const archetype = ARCHETYPE_IDS.find((id) => id === field(form, 'archetype'));
    const draft = field(form, 'draft') !== '';
    // Checked before anything is created: a refused agent must not leave a showcase behind.
    if (draft) {
      deps.llms.get(field(form, 'provider'));
      if (!field(form, 'model')) throw new UserError('Choose a model for the agent');
    }
    const { id } = await showcases.create({
      slug,
      name: field(form, 'name'),
      ...(archetype ? { archetype } : {}),
      sources: sourcesFromForm(form),
      ...(draft
        ? {
            brief: field(form, 'brief'),
            agent: { provider: field(form, 'provider'), model: field(form, 'model') },
          }
        : {}),
    });
    c.header('HX-Redirect', `/showcases/${id}/design`);
    return c.body(null, 204);
  });

  const page = async (id: number) => {
    const [detail, topics] = await Promise.all([showcases.detail(id), showcases.sourceTopics(id)]);
    return { detail: found(detail), topics };
  };

  const items = async (id: number, status: ItemFilterId, offset: number) => {
    const rows = await showcases.items(id, {
      ...(status ? { status } : {}),
      limit: ITEMS_PAGE + 1,
      offset,
    });
    return {
      showcaseId: id,
      status,
      items: rows.slice(0, ITEMS_PAGE),
      next: rows.length > ITEMS_PAGE ? offset + ITEMS_PAGE : null,
    };
  };

  app.get('/showcases/:id', async (c) => {
    const id = intParam(c, 'id');
    const [{ detail, topics }, list] = await Promise.all([
      page(id),
      items(id, itemFilter(c.req.query('status')), 0),
    ]);
    return renderPage(
      c,
      <ShowcasePage detail={detail} tab="items" topics={topics}>
        <ItemsTab {...list} failed={detail.counts.failed} />
      </ShowcasePage>,
    );
  });

  app.get('/showcases/:id/items', async (c) => {
    const offset = Math.max(0, Number(c.req.query('offset')) || 0);
    const list = await items(intParam(c, 'id'), itemFilter(c.req.query('status')), offset);
    return c.html(<ItemRows {...list} />);
  });

  app.get('/showcases/:id/design', async (c) => {
    const id = intParam(c, 'id');
    const [{ detail, topics }, llmProviders, suggested] = await Promise.all([
      page(id),
      llmOptions(deps.llms),
      suggestedAgent(),
    ]);
    return renderPage(
      c,
      <ShowcasePage detail={detail} tab="design" topics={topics}>
        <AgentCard
          id={id}
          drafts={detail.drafts}
          llmProviders={llmProviders}
          suggested={suggested}
        />
        <DesignTab detail={detail} topics={topics} />
      </ShowcasePage>,
    );
  });

  /** The Rules tab's content; `known` is a detail already read in this request. */
  const rulesTab = async (
    id: number,
    extra: Pick<RulesTabProps, 'attempt'> = {},
    known?: ShowcaseDetail,
  ) => {
    const [detail, topics, categories, channels, llmProviders] = await Promise.all([
      known ?? showcases.detail(id),
      showcases.sourceTopics(id),
      deps.categories.list(),
      deps.channels.list(),
      llmOptions(deps.llms),
    ]);
    const props = { detail: found(detail), topics, categories, channels, llmProviders };
    return { ...props, node: <RulesTab {...props} {...extra} /> };
  };

  app.get('/showcases/:id/rules', async (c) => {
    const { detail, topics, node } = await rulesTab(intParam(c, 'id'));
    return renderPage(
      c,
      <ShowcasePage detail={detail} tab="rules" topics={topics}>
        {node}
      </ShowcasePage>,
    );
  });

  /** The Design tab's content after a save, a rollback or an attempt at one. */
  const designTab = async (
    c: Context,
    id: number,
    extra: Pick<DesignTabProps, 'attempt' | 'jsonAttempt'> = {},
    known?: ShowcaseDetail,
  ) => {
    const [detail, topics] = await Promise.all([
      known ?? showcases.detail(id),
      showcases.sourceTopics(id),
    ]);
    return c.html(<DesignTab detail={found(detail)} topics={topics} {...extra} />);
  };

  /** A detail whose configuration the forms can build on. */
  const editable = async (id: number) => {
    const detail = found(await showcases.detail(id));
    if (!detail.draft)
      throw new UserError('The stored configuration cannot be read: save a valid one as JSON');
    return { detail, base: detail.draft.config };
  };

  app.post('/showcases/:id/design', async (c) => {
    const id = intParam(c, 'id');
    const [form, { detail, base }] = await Promise.all([body(c), editable(id)]);
    const file = fieldFile(form, 'logo');
    const logo = file
      ? await showcases.addImage(new Uint8Array(await file.arrayBuffer()))
      : field(form, 'logoRemove')
        ? null
        : undefined;
    const config = designFromForm(base, form, logo);
    const feedback = feedbackOf(await showcases.save(id, config, saveOptions(form)));
    if (feedback) return designTab(c, id, { attempt: { config, feedback } }, detail);
    toast(c, 'Design saved');
    return designTab(c, id);
  });

  app.post('/showcases/:id/config', async (c) => {
    const id = intParam(c, 'id');
    const form = await body(c);
    const text = field(form, 'config');
    let config: unknown;
    try {
      config = JSON.parse(text);
    } catch (error) {
      const issues = [{ path: '', message: `Not valid JSON: ${(error as Error).message}` }];
      return designTab(c, id, { jsonAttempt: { text, feedback: { issues } } });
    }
    const feedback = feedbackOf(await showcases.save(id, config, saveOptions(form)));
    if (feedback) return designTab(c, id, { jsonAttempt: { text, feedback } });
    toast(c, 'Configuration saved');
    return designTab(c, id);
  });

  app.post('/showcases/:id/rollback/:revision', async (c) => {
    const id = intParam(c, 'id');
    const revision = intParam(c, 'revision');
    const result = await showcases.rollback(id, revision);
    if (result.saved) toast(c, `Revision ${revision} is current again, as ${result.revision}`);
    else
      toast(
        c,
        `Revision ${revision} is no longer valid${'issues' in result ? `: ${result.issues[0]?.message ?? ''}` : ''}`,
        true,
      );
    return designTab(c, id);
  });

  app.post('/showcases/:id/rules', async (c) => {
    const id = intParam(c, 'id');
    const [form, { detail, base }] = await Promise.all([body(c), editable(id)]);
    const config: ShowcaseConfigV1 = rulesFromForm(base, form);
    const feedback = feedbackOf(await showcases.save(id, config, saveOptions(form)));
    if (!feedback) toast(c, 'Rules saved');
    const tab = feedback
      ? await rulesTab(id, { attempt: { config, feedback } }, detail)
      : await rulesTab(id);
    return c.html(tab.node);
  });

  app.post('/showcases/:id/sources', async (c) => {
    const id = intParam(c, 'id');
    await showcases.setSources(id, sourcesFromForm(await body(c)));
    toast(c, 'Sources saved');
    return c.html((await rulesTab(id)).node);
  });

  /** Starts an agent draft (or a refinement) and shows how it goes. */
  app.post('/showcases/:id/draft', async (c) => {
    const id = intParam(c, 'id');
    const form = await body(c);
    await showcases.draftWithAgent(id, {
      brief: field(form, 'brief'),
      provider: field(form, 'provider'),
      model: field(form, 'model'),
      refine: field(form, 'refine') !== '',
    });
    const detail = found(await showcases.detail(id));
    return c.html(<DraftStatus id={id} draft={detail.drafts[0]} />);
  });

  /** Polled while a draft runs; once it is done the page reloads with the new configuration. */
  app.get('/showcases/:id/draft', async (c) => {
    const id = intParam(c, 'id');
    const [draft] = found(await showcases.detail(id)).drafts;
    if (draft?.status === 'done') c.header('HX-Refresh', 'true');
    return c.html(<DraftStatus id={id} draft={draft} />);
  });

  /**
   * Pushes the draft and mints a 24-hour link to the draft site. A write, so it is a guarded POST;
   * the answer is the link itself, which opens the site in a new tab and is never cached.
   */
  app.post('/showcases/:id/preview', async (c) => {
    const { url } = await showcases.previewLink(intParam(c, 'id'));
    if (!isHttpUrl(url)) throw new UserError('The showcase answered an unusable link');
    c.header('Cache-Control', 'no-store');
    return c.html(<PreviewLink url={url} />);
  });

  const header = async (c: Context, id: number) =>
    c.html(<ShowcaseHeader detail={found(await showcases.detail(id))} />);

  for (const [path, run, done] of [
    ['live', (id: number) => showcases.goLive(id), 'The site is open to readers'],
    ['pause', (id: number) => showcases.pause(id), 'The site is paused'],
    ['resume', (id: number) => showcases.resume(id), 'The site is open again'],
    ['archive', (id: number) => showcases.archive(id), 'The showcase is archived'],
  ] as const)
    app.post(`/showcases/:id/${path}`, async (c) => {
      const id = intParam(c, 'id');
      await run(id);
      toast(c, done);
      return header(c, id);
    });

  app.post('/showcases/:id/republish', async (c) => {
    const id = intParam(c, 'id');
    const queued = await showcases.republishAll(id);
    toast(c, `${queued} ${queued === 1 ? 'entry' : 'entries'} queued`);
    return header(c, id);
  });

  app.post('/showcases/:id/rename', async (c) => {
    const id = intParam(c, 'id');
    await showcases.rename(id, field(await body(c), 'slug').toLowerCase());
    c.header('HX-Redirect', `/showcases/${id}`);
    return c.body(null, 204);
  });

  app.delete('/showcases/:id', async (c) => {
    await showcases.remove(intParam(c, 'id'));
    c.header('HX-Redirect', '/showcases');
    return c.body(null, 204);
  });

  app.post('/showcases/:id/verify', async (c) => {
    const id = intParam(c, 'id');
    return c.html(<VerifyResult id={id} report={await showcases.verify(id)} />);
  });

  app.post('/showcases/:id/withdraw-unknown', async (c) => {
    const id = intParam(c, 'id');
    const keys = field(await body(c), 'keys')
      .split(',')
      .filter(Boolean);
    const added = await showcases.withdrawUnknown(id, keys);
    toast(c, `${added} ${added === 1 ? 'entry' : 'entries'} queued for withdrawal`);
    return c.html('');
  });

  app.post('/showcases/:id/backfill/preview', async (c) => {
    const id = intParam(c, 'id');
    const preview = await showcases.backfillPreview(id, backfillFilter(await body(c)));
    return c.html(<BackfillResult id={id} preview={preview} />);
  });

  app.post('/showcases/:id/backfill', async (c) => {
    const id = intParam(c, 'id');
    const added = await showcases.backfill(id, backfillFilter(await body(c)));
    toast(c, `${added} ${added === 1 ? 'post' : 'posts'} added`);
    return c.html(<BackfillResult id={id} added={added} />);
  });

  app.post('/showcases/:id/retry-failed', async (c) => {
    const id = intParam(c, 'id');
    const queued = await showcases.retryFailed(id);
    toast(c, `${queued} queued again`);
    const [detail, list] = await Promise.all([showcases.detail(id), items(id, '', 0)]);
    return c.html(<ItemsTab {...list} failed={found(detail).counts.failed} />);
  });

  /** The overrides editor of one entry, with the tracks it can be filed under. */
  app.get('/showcases/:id/items/:key', async (c) => {
    const id = intParam(c, 'id');
    const [item, detail] = await Promise.all([
      showcases.item(id, itemKey(c)),
      showcases.detail(id),
    ]);
    return c.html(
      <ItemDialog detail={found(item)} tracks={found(detail).draft?.config.site.tracks ?? []} />,
    );
  });

  const itemRow = async (c: Context, id: number, key: string) =>
    c.html(<ItemRow item={found(await showcases.item(id, key)).item} />);

  app.post('/showcases/:id/items/:key/overrides', async (c) => {
    const id = intParam(c, 'id');
    const key = itemKey(c);
    const form = await body(c);
    if (field(form, 'clear')) {
      await showcases.setOverrides(id, key, {});
      return itemRow(c, id, key);
    }
    const file = fieldFile(form, 'coverFile');
    const [current, cover] = await Promise.all([
      showcases.item(id, key),
      file ? file.arrayBuffer().then((data) => showcases.addImage(new Uint8Array(data))) : null,
    ]);
    const overrides = overridesFromForm(form, found(current).item.overrides, cover);
    if (typeof overrides === 'string') throw new UserError(overrides);
    await showcases.setOverrides(id, key, overrides);
    return itemRow(c, id, key);
  });

  const ITEM_ACTIONS: Record<string, (id: number, key: string) => Promise<unknown>> = {
    'publish-anyway': (id, key) => showcases.publishAnyway(id, key),
    dismiss: (id, key) => showcases.dismiss(id, key),
    freeze: (id, key) => showcases.freeze(id, key, true),
    unfreeze: (id, key) => showcases.freeze(id, key, false),
    accept: (id, key) => showcases.acceptUpdate(id, key),
    unpublish: (id, key) => showcases.unpublish(id, key),
    /** By hand, whatever the rules say: the entry's post is published as the Publish button does. */
    publish: async (id, key) => {
      const { postId } = found(await showcases.item(id, key)).item;
      if (postId === null) throw new UserError('Its post is gone: it cannot be published again');
      await showcases.publish(id, postId);
    },
  };

  app.post('/showcases/:id/items/:key/:action', async (c) => {
    const id = intParam(c, 'id');
    const key = itemKey(c);
    const name = c.req.param('action') ?? '';
    const action = Object.hasOwn(ITEM_ACTIONS, name) ? ITEM_ACTIONS[name] : undefined;
    if (!action) throw new HTTPException(404);
    await action(id, key);
    return itemRow(c, id, key);
  });

  /**
   * A post's Publish button as it stands. `waited` is how long its last look waited, in seconds:
   * while something is under way it looks again, a little later each time.
   */
  const publishButton = async (c: Context, postId: number, waited = 0) => {
    const badges = (await showcases.badges([postId])).get(postId);
    return c.html(<PublishButton postId={postId} badges={badges} settle waited={waited} />);
  };

  app.get('/posts/:id/publish', (c) => {
    const waited = Number(c.req.query('waited'));
    return publishButton(c, intParam(c, 'id'), waited > 0 ? waited : 0);
  });

  app.post('/posts/:id/showcases/:showcase/publish', async (c) => {
    const postId = intParam(c, 'id');
    await showcases.publish(intParam(c, 'showcase'), postId);
    return publishButton(c, postId);
  });

  app.post('/posts/:id/showcases/:showcase/unpublish', async (c) => {
    const postId = intParam(c, 'id');
    const key = field(await body(c), 'key');
    if (!/^[0-9a-f]{16}$/u.test(key)) throw new HTTPException(400);
    await showcases.unpublish(intParam(c, 'showcase'), key);
    return publishButton(c, postId);
  });

  return app;
}
