import { describe, expect, it, vi } from 'vitest';
import type { Digest, DigestSection, DigestSettings } from '../../src/domain/digest.js';
import { defaultDigestPrompt } from '../../src/digest/digest-prompt.js';
import { UserError } from '../../src/lib/errors.js';
import { createApp } from '../../src/web/app.js';
import type { WebDeps } from '../../src/web/deps.js';

const digest = (id: number, fields: Partial<Digest> = {}): Digest => ({
  id,
  sectionId: 4,
  windowEnd: new Date(Date.UTC(2026, 11, 19 + id, 16)),
  status: 'done',
  title: `Headline ${id}`,
  content: '## In short\n\nAs in [D1].\n\n## Markets\n\nMore',
  provider: 'codex',
  model: 'm',
  writtenAt: new Date('2026-12-22T16:02:00Z'),
  readAt: null,
  error: null,
  retryAt: null,
  ...fields,
});
const settings = { times: ['08:00'], timeZone: 'America/Los_Angeles' };
const section = (id: number, name: string, fields: Partial<DigestSection> = {}): DigestSection => ({
  id,
  name,
  settings,
  unread: false,
  writing: false,
  ...fields,
});

function setup(
  all: Digest[] = [digest(3), digest(2, { readAt: new Date() }), digest(1)],
  sections = [section(4, 'Trading', { unread: true }), section(5, 'AI', { writing: true })],
) {
  const digests = {
    settings: async () => [],
    sections: async () => sections,
    latest: async (id: number) => all.find((item) => item.sectionId === id) ?? null,
    latestWritten: async () => all.slice(0, 1),
    get: async (id: number) => all.find((item) => item.id === id) ?? null,
    sources: async () => [],
    images: async () => [],
    history: async () => all,
    markRead: vi.fn(async (_id: number) => {}),
    delete: vi.fn(async (_id: number) => {}),
    removeSettings: vi.fn(async (_id: number) => {}),
  };
  const digestScheduler = {
    configure: vi.fn(async (_settings: DigestSettings) => {}),
    create: vi.fn(async (_sectionId: number) => 9),
    rewrite: vi.fn(async () => {}),
  };
  const names = sections.map(({ id, name }) => ({ id, name }));
  const app = createApp({
    digests,
    digestScheduler,
    sections: {
      list: async () => names,
      get: async (id: number) => names.find((item) => item.id === id) ?? null,
    },
    prompts: { list: async () => [] },
    llms: { list: () => [] },
  } as unknown as WebDeps);
  const send = (method: string, path: string, form: [string, string][] = []) =>
    app.request(path, {
      method,
      headers: { 'HX-Request': 'true', 'content-type': 'application/x-www-form-urlencoded' },
      ...(method === 'DELETE' ? {} : { body: new URLSearchParams(form) }),
    });
  const page = async (path: string) => (await app.request(path)).text();
  return { app, send, page, digests, digestScheduler };
}

const view = async (fields: Partial<Digest>) => {
  const { page, digests } = setup([digest(3, fields)]);
  return { html: await page('/digests/3/view'), read: digests.markRead };
};

describe('digest pages', () => {
  it('overviews the sections in brief, without reading them', async () => {
    const { page, digests } = setup();
    const html = await page('/digests');
    expect(html).toContain('href="/digests/3">Headline 3</a>');
    expect(html).toContain('As in');
    expect(html).not.toContain('Markets');
    expect(html).toContain('First digest');
    expect(digests.markRead).not.toHaveBeenCalled();
    expect(await setup([], []).page('/digests')).toContain('No digests yet');
    const single = await setup([], [section(4, 'Trading')]).app.request('/digests');
    expect(single.headers.get('location')).toBe('/digests/sections/4');
  });

  it('puts every digest of the section one click away and marks what is unread', async () => {
    const { app, page, digests } = setup();
    const html = await page('/digests/sections/4');
    const list = html.slice(html.indexOf('class="digest-list"'));
    expect(list).toMatch(/href="\/digests\/3" aria-current="page"/);
    expect(list).toMatch(/href="\/digests\/2"/);
    expect(list).toMatch(/Tue,? 22 Dec/);
    expect(list).toContain('08:00');
    // The one being read is not unread; of the others, only the first is.
    expect(list.match(/aria-label="Unread"/g)).toHaveLength(1);
    expect(digests.markRead.mock.calls).toEqual([[3]]);
    // Its neighbors follow the text, and a cited digest is a link.
    const middle = await page('/digests/2');
    expect(middle).toMatch(/digest-nav"[^>]*><a href="\/digests\/3">.*<a href="\/digests\/1">/);
    expect(middle).toMatch(/class="cite" href="\/digests\/1"/);
    expect(digests.markRead).toHaveBeenCalledTimes(1);
    expect((await app.request('/digests/8')).status).toBe(404);
    expect((await app.request('/digests/sections/8')).status).toBe(404);
    expect(await page('/digests/sections/5')).toContain('The first digest comes');
  });

  it('refreshes while it is written and shows why it failed', async () => {
    const running = await view({ status: 'running' });
    expect(running.html).toContain('hx-trigger="every 3s');
    expect(running.read).not.toHaveBeenCalled();
    const held = await view({ status: 'queued', error: 'busy', retryAt: new Date() });
    expect(held.html).toContain('hx-trigger="every 30s');
    const failed = await view({ status: 'failed', error: 'no quota' });
    expect(failed.html).toContain('<p class="post-error">no quota</p>');
    expect(failed.html).toContain('As in');
    expect((await view({})).read).toHaveBeenCalledWith(3);
  });

  it('writes, rewrites and deletes within the section', async () => {
    const { send, digests, digestScheduler } = setup();
    const created = await send('POST', '/digests/sections/4');
    expect(created.headers.get('hx-redirect')).toBe('/digests/9');
    expect(digestScheduler.create).toHaveBeenCalledWith(4);
    expect((await send('POST', '/digests/3/rewrite')).status).toBe(200);
    expect(digestScheduler.rewrite).toHaveBeenCalledWith(3);
    const deleted = await send('DELETE', '/digests/2');
    expect(deleted.headers.get('hx-redirect')).toBe('/digests/sections/4');
    expect(digests.delete).toHaveBeenCalledWith(2);
  });
});

describe('digest settings', () => {
  it('saves one section with every time, and no copy of its default prompt', async () => {
    const { send, digestScheduler } = setup();
    const form: [string, string][] = [
      ['time', '08:00'],
      ['time', ''],
      ['time', '20:00'],
      ['timeZone', 'Europe/Berlin'],
      ['provider', 'codex'],
      ['model', ' m '],
    ];
    // Browsers send line breaks as CRLF.
    const prompt = defaultDigestPrompt('Trading').replaceAll('\n', '\r\n');
    const saved = await send('POST', '/admin/digests/4', [...form, ['prompt', prompt]]);
    expect(await saved.text()).toMatch(/^<details[^>]*id="digest-4" open/);
    expect(digestScheduler.configure).toHaveBeenLastCalledWith({
      sectionId: 4,
      times: ['08:00', '20:00'],
      timeZone: 'Europe/Berlin',
      provider: 'codex',
      model: 'm',
      prompt: null,
    });
    await send('POST', '/admin/digests/4', [['prompt', 'Mine\r\ntoo']]);
    expect(digestScheduler.configure.mock.lastCall![0]).toMatchObject({
      times: [],
      prompt: 'Mine\ntoo',
    });
    digestScheduler.configure.mockRejectedValueOnce(new UserError('Choose a model'));
    const refused = await send('POST', '/admin/digests/4');
    expect([refused.status, await refused.text()]).toEqual([422, 'Choose a model']);
    expect((await send('POST', '/admin/digests/8')).status).toBe(404);
  });

  it('turns a section off', async () => {
    const { send, digests } = setup();
    expect(await (await send('DELETE', '/admin/digests/5')).text()).toContain('>Off<');
    expect(digests.removeSettings).toHaveBeenCalledWith(5);
  });
});
