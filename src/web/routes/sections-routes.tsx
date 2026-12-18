import { type Context, Hono } from 'hono';
import { UserError } from '../../lib/errors.js';
import type { WebDeps } from '../deps.js';
import { formFields, found, intParam, toast } from '../http-helpers.js';
import { SectionSelect } from '../views/components/add-channel-dialog.js';
import { ChannelGroups } from '../views/components/channel-groups.js';
import { SectionPicker } from '../views/components/section-picker.js';

/** Sections group channels on the channels page; a channel belongs to at most one. */
export function sectionsRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  const groups = async (c: Context) => {
    const [sections, channels] = await Promise.all([
      deps.sections.list(),
      deps.channels.listWithStats(),
    ]);
    return c.html(
      <>
        <ChannelGroups sections={sections} channels={channels} sources={deps.sources.list()} />
        {/* The add-channel dialog lists sections too. */}
        <SectionSelect sections={sections} oob />
      </>,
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
    return groups(c);
  });

  app.post('/sections/:id/move', async (c) => {
    const id = intParam(c, 'id');
    found(await deps.sections.get(id));
    const { before = '' } = await formFields(c);
    await deps.sections.move(id, before ? Number(before) || null : null);
    return groups(c);
  });

  app.delete('/sections/:id', async (c) => {
    await deps.sections.delete(intParam(c, 'id'));
    return groups(c);
  });

  app.post('/channels/:id/section', async (c) => {
    const { sectionId = '', newSection = '' } = await formFields(c);
    // The section menu can create the section it files the channel into.
    const created = newSection.trim() ? await deps.sections.create(newSection.trim()) : null;
    const id = created ?? (sectionId ? Number(sectionId) || 0 : null);
    const section = id === null ? null : found(await deps.sections.get(id));
    const channel = found(await deps.channels.setSection(intParam(c, 'id'), section?.id ?? null));
    // Dragging re-renders the groups; the channel page re-renders its section menu.
    if (c.req.header('HX-Target') === 'channel-groups') return groups(c);
    toast(c, section ? `Moved to ${section.name}` : 'Removed from section');
    return c.html(<SectionPicker channel={channel} sections={await deps.sections.list()} />);
  });

  return app;
}

async function sectionName(c: Context): Promise<string> {
  const { name = '' } = await formFields(c);
  if (!name) throw new UserError('Section name is required');
  return name;
}
