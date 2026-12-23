import { type Context, Hono } from 'hono';
import { defaultDigestPrompt } from '../../digest/digest-prompt.js';
import { slotsAround } from '../../digest/schedule.js';
import type { Digest, DigestSection } from '../../domain/digest.js';
import { errorFields, logEvent } from '../../lib/log.js';
import type { WebDeps } from '../deps.js';
import { found, intParam, renderPage, toast } from '../http-helpers.js';
import { llmOptions } from '../llm-options.js';
import { DigestSettingsRow, type DigestSettingsView } from '../views/components/digest-settings.js';
import {
  DigestOverviewPage,
  DigestPage,
  DigestSectionEmptyPage,
  DigestView,
  type DigestViewProps,
} from '../views/pages/digest-page.js';

/** Digests listed beside one: two months of daily ones. */
const HISTORY = 60;

const lines = (text: string) => text.replace(/\r\n/gu, '\n').trim();

/** A settings row for every section, in their order. */
export async function digestSettingsViews(deps: WebDeps): Promise<DigestSettingsView[]> {
  const [all, sections, prompts] = await Promise.all([
    deps.digests.settings(),
    deps.sections.list(),
    deps.prompts.list(null),
  ]);
  const suggested = all[0] ?? prompts.find((prompt) => prompt.contentType === 'text') ?? null;
  return sections.map((section) => ({
    section,
    settings: all.find((settings) => settings.sectionId === section.id) ?? null,
    suggested,
  }));
}

/** When the section's next digest is due; null when none is scheduled. */
function nextOf({ settings }: DigestSection): Date | null {
  const slots = settings && slotsAround(settings.times, settings.timeZone, Date.now());
  return slots && new Date(slots.next);
}

export function digestRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  const view = async (digest: Digest, section: DigestSection | undefined) => {
    const [sources, images, history] = await Promise.all([
      deps.digests.sources([digest.id]),
      deps.digests.images([digest.id]),
      deps.digests.history(digest, HISTORY),
    ]);
    const timeZone = section?.settings?.timeZone ?? 'UTC';
    return { digest, sources, images, history, timeZone } satisfies DigestViewProps;
  };

  /** Opening a digest reads it; the page does not wait for that to be stored. */
  const markRead = (digest: Digest) => {
    if (digest.content === null || digest.readAt) return;
    deps.digests
      .markRead(digest.id)
      .catch((error: unknown) => logEvent('warn', 'digest.read_failed', errorFields(error)));
  };

  const page = async (c: Context, digest: Digest, sections: DigestSection[]) => {
    const section = found(sections.find((item) => item.id === digest.sectionId));
    const props = await view(digest, section);
    markRead(digest);
    // This page is the reading: its own dot goes with it.
    const unread = props.history.some(
      (item) => item.id !== digest.id && item.writtenAt && !item.readAt,
    );
    return renderPage(
      c,
      <DigestPage
        {...props}
        sections={sections.map((item) => (item === section ? { ...item, unread } : item))}
        section={section}
        next={nextOf(section)}
      />,
    );
  };

  app.get('/digests', async (c) => {
    const [sections, digests] = await Promise.all([
      deps.digests.sections(),
      deps.digests.latestWritten(),
    ]);
    // With one section there is nothing to overview.
    if (sections.length === 1) return c.redirect(`/digests/sections/${sections[0]!.id}`);
    const ids = digests.map((digest) => digest.id);
    const [sources, images] = await Promise.all([
      deps.digests.sources(ids),
      deps.digests.images(ids),
    ]);
    return renderPage(
      c,
      <DigestOverviewPage
        items={sections.map((section) => {
          const digest = digests.find((item) => item.sectionId === section.id) ?? null;
          return {
            section,
            digest,
            sources,
            images: images.filter((image) => image.digestId === digest?.id),
            next: nextOf(section),
          };
        })}
      />,
    );
  });

  app.get('/digests/sections/:id', async (c) => {
    const id = intParam(c, 'id');
    const [sections, digest] = await Promise.all([
      deps.digests.sections(),
      deps.digests.latest(id),
    ]);
    if (digest) return page(c, digest, sections);
    const section = found(sections.find((item) => item.id === id));
    return renderPage(
      c,
      <DigestSectionEmptyPage sections={sections} section={section} next={nextOf(section)} />,
    );
  });

  app.post('/digests/sections/:id', async (c) => {
    c.header('HX-Redirect', `/digests/${await deps.digestScheduler.create(intParam(c, 'id'))}`);
    return c.body(null, 204);
  });

  /** A digest with its section's tab data. */
  const load = async (c: Context) => {
    const [digest, sections] = await Promise.all([
      deps.digests.get(intParam(c, 'id')),
      deps.digests.sections(),
    ]);
    return { digest: found(digest), sections };
  };

  const fragment = async (c: Context) => {
    const { digest, sections } = await load(c);
    const section = sections.find((item) => item.id === digest.sectionId);
    if (digest.status === 'done') markRead(digest);
    return c.html(<DigestView {...await view(digest, section)} />);
  };

  app.get('/digests/:id', async (c) => {
    const { digest, sections } = await load(c);
    return page(c, digest, sections);
  });

  app.get('/digests/:id/view', fragment);

  app.post('/digests/:id/rewrite', async (c) => {
    await deps.digestScheduler.rewrite(intParam(c, 'id'));
    return fragment(c);
  });

  app.delete('/digests/:id', async (c) => {
    const digest = found(await deps.digests.get(intParam(c, 'id')));
    await deps.digests.delete(digest.id);
    c.header('HX-Redirect', `/digests/sections/${digest.sectionId}`);
    return c.body(null, 204);
  });

  const row = async (c: Context, id: number, open: boolean) => {
    const [views, llmProviders] = await Promise.all([
      digestSettingsViews(deps),
      llmOptions(deps.llms),
    ]);
    const settings = found(views.find((item) => item.section.id === id));
    return c.html(<DigestSettingsRow {...settings} llmProviders={llmProviders} open={open} />);
  };

  app.post('/admin/digests/:id', async (c) => {
    const section = found(await deps.sections.get(intParam(c, 'id')));
    const form = await c.req.parseBody({ all: true });
    const values = (name: string) =>
      [form[name] ?? []]
        .flat()
        .flatMap((value) => (typeof value === 'string' && value.trim() ? [value.trim()] : []));
    const prompt = lines(values('prompt')[0] ?? '');
    await deps.digestScheduler.configure({
      sectionId: section.id,
      times: values('time'),
      timeZone: values('timeZone')[0] ?? '',
      provider: values('provider')[0] ?? '',
      model: values('model')[0] ?? '',
      // An unchanged default is not stored, so a better one reaches everyone who kept it.
      prompt: prompt && prompt !== defaultDigestPrompt(section.name) ? prompt : null,
    });
    toast(c, `${section.name} digest saved`);
    return row(c, section.id, true);
  });

  app.delete('/admin/digests/:id', async (c) => {
    const id = intParam(c, 'id');
    await deps.digests.removeSettings(id);
    return row(c, id, false);
  });

  return app;
}
