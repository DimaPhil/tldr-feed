import { type Context, Hono } from 'hono';
import { UserError } from '../../lib/errors.js';
import type { WebDeps } from '../deps.js';
import { formFields, found, intParam, toast } from '../http-helpers.js';
import { ChannelGroups } from '../views/components/channel-groups.js';

/** Sections group channels on the channels page; a channel belongs to at most one. */
export function sectionsRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  const groups = async (c: Context) => {
    const [sections, channels] = await Promise.all([
      deps.sections.list(),
      deps.channels.listWithStats(),
    ]);
    return c.html(
      <ChannelGroups sections={sections} channels={channels} sources={deps.sources.list()} />,
    );
  };

  app.post('/sections', async (c) => {
    await deps.sections.create(await sectionName(c));
    return groups(c);
  });

  app.post('/sections/:id', async (c) => {
    const id = intParam(c, 'id');
    found(await deps.sections.get(id));
    await deps.sections.rename(id, await sectionName(c));
    return c.body(null, 204);
  });

  app.delete('/sections/:id', async (c) => {
    await deps.sections.delete(intParam(c, 'id'));
    return groups(c);
  });

  app.post('/channels/:id/section', async (c) => {
    const { sectionId = '' } = await formFields(c);
    const section = sectionId ? found(await deps.sections.get(Number(sectionId) || 0)) : null;
    found(await deps.channels.setSection(intParam(c, 'id'), section?.id ?? null));
    // Drag and drop re-renders the groups; other callers (the channel page) just confirm.
    if (c.req.header('HX-Target') === 'channel-groups') return groups(c);
    toast(c, section ? `Moved to ${section.name}` : 'Moved to Channels');
    return c.body(null, 204);
  });

  return app;
}

async function sectionName(c: Context): Promise<string> {
  const { name = '' } = await formFields(c);
  if (!name) throw new UserError('Section name is required');
  return name;
}
