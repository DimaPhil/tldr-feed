import { type Locator, type Page, expect, test } from '@playwright/test';
import { ChannelsRepo } from '../../src/db/channels-repo.js';
import { createSql } from '../../src/db/client.js';
import { PostsRepo } from '../../src/db/posts-repo.js';
import { youtubePosts } from '../../src/sources/youtube/youtube-mapper.js';

const FAKE = 'http://127.0.0.1:4599';

test.describe.configure({ mode: 'serial' });

async function saveSetting(page: Page, id: string, value: string) {
  const row = page.locator('form.setting', { has: page.locator(`#${id}`) });
  await row.locator('input[name=value]').fill(value);
  await row.locator('button[type=submit]').click();
  await expect(row.locator('.dot.on')).toBeVisible();
}

async function savePrompt(
  scope: Locator,
  type: string,
  values: { provider?: string; model?: string; prompt: string },
) {
  const row = scope.locator('details.prompt-row', { hasText: type });
  await row.locator('summary').click();
  if (values.provider) await row.locator('select[name=provider]').selectOption(values.provider);
  if (values.model) await row.locator('input[name=model]').fill(values.model);
  await row.locator('textarea[name=prompt]').fill(values.prompt);
  await row.getByRole('button', { name: 'Save' }).click();
}

/** Starts a post's analysis from its card, with another prompt when one is given. */
async function analyze(page: Page, card: Locator, prompt?: { type: string; text: string }) {
  await card.getByRole('button', { name: /analyze$/i }).click();
  const dialog = page.locator('dialog[data-modal]');
  if (prompt) await dialog.getByLabel(`${prompt.type} prompt`).fill(prompt.text);
  await dialog.getByRole('button', { name: 'Analyze' }).click();
  await expect(dialog).toHaveCount(0);
}

async function mediaPrompts(page: Page): Promise<string[]> {
  const requests: { path: string; body: { request?: { prompt: string } } | null }[] = await (
    await page.request.get(`${FAKE}/control/requests`)
  ).json();
  return requests.filter((r) => r.path === '/mi/v1/jobs').map((r) => r.body!.request!.prompt);
}

async function upstreamPaths(page: Page): Promise<string[]> {
  const requests: { path: string }[] = await (
    await page.request.get(`${FAKE}/control/requests`)
  ).json();
  return requests.map((r) => r.path);
}

test('admin configures integrations, categories and global prompts', async ({ page }) => {
  await page.goto('/admin');
  await saveSetting(page, 'media_ingest_token', 'media-token');

  const categories = page.locator('#categories');
  await categories.getByPlaceholder('New category').fill('Gadgets');
  await categories.getByPlaceholder('Description').last().fill('Devices and hardware');
  await categories.getByRole('button', { name: 'Add category' }).click();
  await expect(categories.locator('input[name=name]').first()).toHaveValue('Gadgets');

  await page.reload();
  const prompts = page.locator('section.card').first();
  await savePrompt(prompts, 'Text', {
    provider: 'claude-code',
    model: 'fake-model',
    prompt: 'Summarize the post',
  });
  await savePrompt(prompts, 'Video', { prompt: 'Describe the video' });
  await expect(prompts.locator('details.prompt-row', { hasText: 'Text' })).toContainText(
    'fake-model',
  );
  const video = prompts.locator('details.prompt-row', { hasText: 'Video' });
  await expect(video.locator('.prompt-state')).toHaveText('Set');
  await expect(video.locator('select')).toHaveCount(0);

  // Secrets are never rendered back.
  await page.reload();
  await expect(page.locator('#media_ingest_token')).toHaveValue('');
  expect(await page.content()).not.toContain('media-token');
});

test('adding a channel previews its latest posts', async ({ page }) => {
  await page.goto('/channels');
  await page.getByRole('button', { name: 'Add' }).click();
  await page.getByLabel('Channel').fill('@nobody');
  await expect(page.locator('#preview .error')).toBeVisible();

  await page.getByLabel('Channel').fill('@demo');
  const preview = page.locator('.preview');
  await expect(preview).toContainText('Demo Channel');
  await expect(preview.locator('.preview-posts li')).toHaveCount(10);
  await expect(preview.locator('.preview-posts li').first()).toContainText(
    'Hardware · Widget update 25',
  );

  const historyCalls = async () =>
    (await upstreamPaths(page)).filter((path) => path.endsWith('/messages')).length;
  const beforeAdd = await historyCalls();
  await preview.getByRole('button', { name: 'Add' }).click();
  await expect(page).toHaveURL(/\/channels\/\d+$/);
  await expect(page.locator('h1')).toContainText('Demo Channel');
  await expect(page.locator('article.post')).toHaveCount(20);
  // The proxy is private: the page shows the app's own copy of the photo.
  const avatar = page.locator('h1 .channel-avatar img.loaded');
  await expect(avatar).toHaveAttribute('src', /^\/avatars\/[0-9a-f]{64}\.jpg$/);
  // Adding reuses the preview's posts and the first page renders from storage.
  await page.reload();
  expect(await historyCalls()).toBe(beforeAdd);
});

test('channel view pages through history and filters', async ({ page }) => {
  await page.goto('/channels');
  // The whole row opens the channel, not only its name.
  await page
    .locator('.channel-row', { hasText: 'Demo Channel' })
    .click({ position: { x: 4, y: 4 } });
  await expect(page).toHaveURL(/\/channels\/\d+$/);
  await expect(page.locator('article.post')).toHaveCount(20);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.locator('article.post')).toHaveCount(25);
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);

  await page.getByLabel('Search posts').fill('widget 7');
  await expect(page.locator('article.post')).toHaveCount(1);
  await expect(page.locator('article.post')).toContainText('Widget update 7');
  // The filter lives in the address: a reload keeps it.
  await expect(page).toHaveURL(/\?q=widget\+7$/);
  await page.reload();
  await expect(page.getByLabel('Search posts')).toHaveValue('widget 7');
  await expect(page.locator('article.post')).toHaveCount(1);
});

test('forum navigation preserves the topic on search, reload, and sync', async ({ page }) => {
  await page.goto('/channels');
  await page.locator('.channel-row', { hasText: 'Demo Channel' }).click();
  const topics = page.getByRole('combobox', { name: 'Topic' });
  await expect(topics).toBeVisible();
  await expect(page.locator('.htmx-settling')).toHaveCount(0);
  await expect(topics.locator('optgroup[label="No posts yet"] option')).toHaveText(/Методички/);
  await expect(topics.locator('option[value="42"]')).toHaveText('Hardware · 13');
  await topics.selectOption('42');
  await expect(page).toHaveURL(/topic=42/);
  await expect(page.locator('article.post')).toHaveCount(13);
  await page.getByLabel('Search posts').fill('widget 7');
  await expect(page.locator('article.post')).toHaveCount(1);
  await page.reload();
  await expect(topics).toHaveValue('42');
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/sync') && r.ok()),
    page.getByRole('button', { name: 'Check for new posts' }).click(),
  ]);
  await expect(topics).toHaveValue('42');
  await expect(page.locator('article.post .post-topic')).toHaveText('Hardware');
  await topics.selectOption('1');
  await expect(page.locator('article.post')).toHaveCount(0);
  await page.setViewportSize({ width: 360, height: 740 });
  await topics.selectOption('73');
  await expect(page).toHaveURL(/topic=73/);
  await expect(topics).toHaveValue('73');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await topics.selectOption('');
  await expect(page.locator('article.post')).toHaveCount(1);
});

test('topic prompts follow the feed selection, persist and reset independently', async ({
  page,
}) => {
  await page.goto('/channels');
  await page.locator('.channel-row', { hasText: 'Demo Channel' }).click();
  await expect(page.locator('#topics')).toBeVisible();
  await expect(page.locator('.htmx-settling')).toHaveCount(0);
  await page.getByLabel('Topic', { exact: true }).selectOption('42');
  await expect(page).toHaveURL(/topic=42/);
  const dialog = page.locator('#prompts-dialog');
  const scope = dialog.getByLabel('Prompt scope');
  const video = dialog.locator('details.prompt-row', { hasText: 'Video' });
  const open = () => page.getByRole('button', { name: 'Prompts' }).click();
  await open();
  await expect(scope).toHaveValue('42');
  await expect(video.locator('form')).toHaveAttribute('hx-post', /topics\/42\/prompts\/video$/);
  await expect(video.locator('textarea')).toHaveValue('Describe the video');
  await savePrompt(dialog, 'Video', { prompt: 'Topic instructions' });
  await expect(video.locator('.badge')).toHaveText('Override');
  await page.reload();
  await open();
  await expect(video.locator('textarea')).toHaveValue('Topic instructions');
  await scope.selectOption('1');
  await expect(video.locator('.badge')).toHaveText('Global');
  await scope.selectOption('');
  await expect(video.locator('form')).toHaveAttribute(
    'hx-post',
    /^\/channels\/\d+\/prompts\/video$/,
  );
  await savePrompt(dialog, 'Video', { prompt: 'Channel instructions' });
  await expect(video.locator('.badge')).toHaveText('Override');
  await scope.selectOption('42');
  await expect(video.locator('textarea')).toHaveValue('Topic instructions');
  await savePrompt(dialog, 'Video', { prompt: '' });
  await expect(video.locator('.badge')).toHaveText('Channel');
  await expect(video.locator('textarea')).toHaveValue('Channel instructions');
  await scope.selectOption('');
  await expect(video.locator('.badge')).toHaveText('Override');
  await video.locator('summary').click();
  await video.getByRole('button', { name: 'Reset' }).click();
  await expect(video.locator('.badge')).toHaveText('Global');
  const channel = new URL(page.url()).pathname;
  expect(
    (
      await page.request.post(`${channel}/topics/99999/prompts/video`, {
        headers: { 'HX-Request': 'true' },
        form: { prompt: 'unknown' },
      })
    ).status(),
  ).toBe(404);
});

test('analyzing a post combines media and text analysis', async ({ page }) => {
  await page.goto('/channels');
  await page.getByRole('link', { name: /Demo Channel/ }).click();
  const post = page.locator('article.post', { hasText: 'Widget update 25' });
  await analyze(page, post);
  await expect(post.locator('.summary')).toHaveText('TLDR: Widget update 25 with video.', {
    timeout: 15_000,
  });
  await expect(post.locator('.tag')).toHaveText('Gadgets');
  await expect(post.locator('.chip.done')).toHaveCount(1);
  expect((await mediaPrompts(page)).at(-1)).toMatch(/^Describe the video\n\nAssign the content/);
  await post.locator('.post-permalink').click();
  const views = page.getByRole('navigation', { name: 'Views' });
  await views.getByRole('link', { name: 'Article', exact: true }).click();
  await expect(page.locator('article.article .dek')).toHaveText(
    'TLDR: Widget update 25 with video.',
  );
  await views.getByRole('link', { name: 'Transcript', exact: true }).click();
  await expect(page.locator('article.transcript section p').first()).toBeVisible();
});

test('an analysis takes a prompt of its own; the next one starts from the configured one', async ({
  page,
}) => {
  await page.goto('/channels');
  await page.getByRole('link', { name: /Demo Channel/ }).click();
  const post = page.locator('article.post', { hasText: 'Widget update 25' });
  const jobs = (await mediaPrompts(page)).length;
  await analyze(page, post, { type: 'Video', text: 'List every widget' });
  await expect.poll(async () => (await mediaPrompts(page)).length).toBe(jobs + 1);
  expect((await mediaPrompts(page)).at(-1)).toMatch(/^List every widget\n\n/);
  await expect(post).toHaveAttribute('data-status', 'done', { timeout: 15_000 });

  // From the post's page: the configured prompts again, used as they are.
  await post.locator('.post-permalink').click();
  await page.getByRole('button', { name: 'Re-analyze' }).click();
  const dialog = page.locator('dialog[data-modal]');
  await expect(dialog.getByLabel('Video prompt')).toHaveValue('Describe the video');
  await expect(dialog.getByLabel('Text prompt')).toHaveValue('Summarize the post');
  // A selection that ends outside the dialog keeps it open; a click there closes it.
  const box = (await dialog.getByLabel('Video prompt').boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 15);
  await page.mouse.down();
  await page.mouse.move(5, 5);
  await page.mouse.up();
  await expect(dialog).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Re-analyze' }).click();
  await dialog.getByRole('button', { name: 'Analyze' }).click();
  await expect.poll(async () => (await mediaPrompts(page)).length).toBe(jobs + 2);
  expect((await mediaPrompts(page)).at(-1)).toMatch(/^Describe the video\n\n/);
  await expect(page.locator('#post-view')).toHaveAttribute('data-status', 'done', {
    timeout: 15_000,
  });
});

test('channel prompts and the media provider override global ones', async ({ page }) => {
  // The global provider is a setting; a channel follows it until it chooses its own.
  await page.goto('/admin');
  const setting = page.locator('form.setting', { has: page.locator('#media_provider') });
  await expect(setting.locator('select')).toHaveValue('codex');
  const writerFallback = page.locator('#writer_fallback');
  const speechFallback = page.locator('#transcription_fallback');
  await expect(writerFallback).toHaveValue('off');
  await expect(writerFallback.locator('option[value=codex]')).toBeDisabled();
  await expect(speechFallback).toBeHidden();
  await writerFallback.selectOption('claude-code');
  await page.getByRole('button', { name: 'Save Writer fallback' }).click();
  await expect(page.getByRole('button', { name: 'Clear Writer fallback' })).toBeVisible();
  const globalTranscription = page.locator('form.setting', { has: page.locator('#transcription') });
  await expect(globalTranscription.locator('select')).toHaveValue('auto');
  await globalTranscription.locator('select').selectOption('codex');
  await globalTranscription.locator('button[type=submit]').click();
  await expect(
    globalTranscription.getByRole('button', { name: 'Clear Transcription' }),
  ).toBeVisible();

  await expect(speechFallback).toHaveValue('off');
  await speechFallback.selectOption('auto');
  await page.getByRole('button', { name: 'Save Transcription fallback' }).click();
  await expect(page.getByRole('button', { name: 'Clear Transcription fallback' })).toBeVisible();
  await setting.locator('select').selectOption('claude-code');
  await setting.locator('button[type=submit]').click();
  await expect(writerFallback.locator('option:checked')).toBeDisabled();
  await expect(writerFallback).toHaveValue('claude-code');
  await expect(writerFallback.locator('option[value=codex]')).toBeEnabled();
  await expect(page.locator('.htmx-settling')).toHaveCount(0);
  await setting.locator('select').selectOption('google-gemini');
  await setting.locator('button[type=submit]').click();
  await expect(setting.getByRole('button', { name: 'Clear Provider' })).toBeVisible();
  await expect(writerFallback).toBeHidden();
  await expect(speechFallback).toBeHidden();
  await page.goto('/channels');
  await page.getByRole('link', { name: /Demo Channel/ }).click();
  await page.getByRole('button', { name: 'Prompts' }).click();
  const dialog = page.locator('#prompts-dialog');
  const provider = dialog.locator('#media-provider select');
  await expect(provider.locator('option:checked')).toHaveText('Global (Gemini)');
  // Transcription is an agent provider's choice: hidden while Gemini analyzes the media.
  await expect(dialog.locator('#transcription')).toHaveCount(0);
  await expect(dialog.locator('#writer-fallback')).toHaveCount(0);
  await provider.selectOption('claude-code');
  await expect(dialog.locator('#media-provider option:checked')).toHaveText('Claude Code');
  // The select arrives with the swap; htmx binds it once the swap settles.
  await expect(dialog.locator('#transcription')).toBeVisible();
  await expect(dialog.locator('.htmx-settling')).toHaveCount(0);
  const writer = dialog.locator('#writer-fallback select');
  const speech = dialog.locator('#transcription-fallback select');
  await expect(writer.locator('option:checked')).toHaveText('Global (Claude Code · inactive)');
  await expect(writer.locator('option[value=claude-code]')).toHaveCount(0);
  await expect(speech.locator('option:checked')).toHaveText('Global (Captions or local Parakeet)');
  for (const [control, target] of [
    [writer, 'codex'],
    [speech, 'auto'],
  ] as const) {
    for (const value of [target, 'off', '']) {
      await control.selectOption(value);
      await expect(control.locator('option[selected]')).toHaveAttribute('value', value);
      await expect(dialog.locator('.htmx-settling')).toHaveCount(0);
    }
  }
  const transcription = dialog.locator('#transcription option:checked');
  await expect(transcription).toHaveText('Global (Codex audio (Astra))');
  const chooseTranscription = async (value: string) => {
    const saved = page.waitForResponse((r) => r.url().endsWith('/transcription'));
    await dialog.locator('#transcription select').selectOption(value);
    expect((await saved).ok()).toBe(true);
    await expect(dialog.locator('.htmx-settling')).toHaveCount(0);
  };
  await chooseTranscription('auto');
  await expect(transcription).toHaveText('Parakeet (local)');
  await expect(speech).toHaveCount(0);
  // Back to the global choice, which the analysis below must send.
  await chooseTranscription('');
  await expect(transcription).toHaveText('Global (Codex audio (Astra))');
  const video = dialog.locator('details.prompt-row', { hasText: 'Video' });
  await expect(video).toContainText('Global');
  await savePrompt(dialog, 'Video', { prompt: 'Channel video prompt' });
  await expect(dialog.locator('details.prompt-row', { hasText: 'Video' })).toContainText(
    'Override',
  );
  await page.keyboard.press('Escape');

  const post = page.locator('article.post', { hasText: 'Widget update 20' });
  await analyze(page, post);
  await expect(post.locator('.summary')).toBeVisible({ timeout: 15_000 });
  expect((await mediaPrompts(page)).at(-1)).toMatch(/^Channel video prompt\n\nAssign the content/);
  const requests: {
    path: string;
    body: { request?: { provider: string; prompt: string; speech?: string } };
  }[] = await (await page.request.get(`${FAKE}/control/requests`)).json();
  expect(
    requests.find((r) => r.body?.request?.prompt.includes('Channel video prompt'))?.body.request,
  ).toMatchObject({ provider: 'claude-code', speech: 'codex' });

  // Back to the default for the tests that follow.
  await page.goto('/admin');
  await setting.getByRole('button', { name: 'Clear Provider' }).click();
  await expect(setting.locator('select')).toHaveValue('codex');
  await page.getByRole('button', { name: 'Clear Writer fallback' }).click();
  await expect(writerFallback).toHaveValue('off');
  await page.getByRole('button', { name: 'Clear Transcription fallback' }).click();
  await expect(speechFallback).toHaveValue('off');
  await globalTranscription.getByRole('button', { name: 'Clear Transcription' }).click();
  await expect(globalTranscription.locator('select')).toHaveValue('auto');
});

test('a channel is kept up to date with and without analyzing its new posts', async ({ page }) => {
  await page.goto('/channels');
  const mode = page.getByRole('combobox', { name: 'New posts' });
  await expect(mode).toHaveValue('off');
  await mode.selectOption('update');
  await expect(page.locator('.follow')).toHaveAttribute('data-mode', 'update');

  // Updating joins the channel and opens the push stream; polling is hourly in e2e, so the
  // new posts can only arrive through a push.
  await expect(async () => {
    const paths = await upstreamPaths(page);
    expect(paths).toContain('/tg/chats/-1009000/join');
    expect(paths).toContain('/tg/updates/stream');
  }).toPass({ timeout: 10_000 });
  const publish = (text: string) =>
    page.request.post(`${FAKE}/control/telegram/messages`, { data: { text } });
  const card = (text: string) => page.locator('article.post').filter({ hasText: text });
  const channelUrl = (await page.getByRole('link', { name: /Demo Channel/ }).getAttribute('href'))!;

  await publish('Quiet gadget note');
  await page.goto(channelUrl);
  await expect(async () => {
    await page.reload();
    await expect(card('Quiet gadget note')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 20_000 });

  // Message dates have a resolution of one second: publish in a later one than the choice.
  await mode.selectOption('analyze');
  await expect(page.locator('.follow')).toHaveAttribute('data-mode', 'analyze');
  await page.waitForTimeout(1100);
  await publish('Fresh gadget launch');
  await expect(async () => {
    await page.reload();
    await expect(card('Fresh gadget launch').locator('.summary')).toHaveText(
      'TLDR: Fresh gadget launch.',
      { timeout: 1000 },
    );
  }).toPass({ timeout: 20_000 });
  // What arrived before the choice stays manual.
  await expect(card('Quiet gadget note').locator('.summary')).toHaveCount(0);
});

test('sync fills bursts larger than one page', async ({ page }) => {
  for (let i = 0; i < 25; i++) {
    await page.request.post(`${FAKE}/control/telegram/messages`, { data: { text: `Burst ${i}` } });
  }
  await page.goto('/channels');
  await page.goto((await page.getByRole('link', { name: /Demo Channel/ }).getAttribute('href'))!);
  await page.getByRole('button', { name: 'Check for new posts' }).click();
  await expect(page.locator('#toast')).toHaveText(/new post|No new posts/);
  // Newest 20 are Bursts 24..5; the rest of the burst must be stored too.
  await expect(page.locator('article.post').first()).toContainText('Burst 24');
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.locator('article.post', { hasText: 'Burst 0' })).toHaveCount(1);
});

test('renaming a category retags analyzed posts', async ({ page }) => {
  await page.goto('/admin');
  const name = page.locator('#categories input[name=name]').first();
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'POST' && /\/admin\/categories\/\d+$/.test(r.url()),
  );
  await name.fill('Devices');
  await name.press('Tab');
  expect((await saved).ok()).toBe(true);

  await page.goto('/channels');
  await page.goto((await page.getByRole('link', { name: /Demo Channel/ }).getAttribute('href'))!);
  await page.getByLabel('Category').selectOption('Devices');
  await expect(page.locator('article.post').first().locator('.tag')).toHaveText('Devices');
});

test('channels are grouped into Slack-style sections', async ({ page }) => {
  const group = (name: string) =>
    page.locator('.channel-group', { has: page.locator('.group-name', { hasText: name }) });
  const names = page.locator('.channel-group .group-name');

  await page.goto('/channels');
  for (const name of ['Gadget news', 'Second']) {
    await page.getByRole('button', { name: 'New section' }).click();
    const dialog = page.locator('#new-section');
    await dialog.getByLabel('Section name').fill(name);
    await dialog.getByRole('button', { name: 'Create' }).click();
    await expect(dialog).not.toBeVisible();
  }
  await expect(names).toHaveText(['Gadget news', 'Second', 'Channels']);
  // The add-channel dialog lists the new sections without a reload.
  await expect(page.locator('#add-section option')).toHaveText([
    'No section',
    'Gadget news',
    'Second',
  ]);

  await page
    .locator('.channel-row', { hasText: 'Demo Channel' })
    .dragTo(group('Gadget news').locator('.channel-list'));
  await expect(group('Gadget news').locator('.channel-row')).toContainText('Demo Channel');

  await group('Second').locator('.group-head').dragTo(group('Gadget news').locator('.group-head'));
  await expect(names).toHaveText(['Second', 'Gadget news', 'Channels']);

  await group('Second').getByRole('button', { name: 'Rename section' }).click();
  await group('Second').getByLabel('Section name').fill('Later');
  await page.keyboard.press('Enter');
  await expect(names).toHaveText(['Later', 'Gadget news', 'Channels']);

  await group('Gadget news').getByRole('button', { name: 'Collapse Gadget news' }).click();
  await expect(group('Gadget news').locator('.channel-row')).toBeHidden();
  await page.reload();
  await expect(group('Gadget news').locator('.channel-row')).toBeHidden();
  await expect(group('Gadget news').locator('.count')).toHaveText('1');
  await group('Gadget news').getByRole('button', { name: 'Collapse Gadget news' }).click();
  await expect(group('Gadget news').locator('.channel-row')).toContainText('Demo Channel');

  page.once('dialog', (dialog) => void dialog.accept());
  await group('Later').getByRole('button', { name: 'Delete section' }).click();
  await expect(names).toHaveText(['Gadget news', 'Channels']);

  // A channel can be filed into a section when it is added.
  // The top Add starts unsectioned; a section's + preselects that section.
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const sectionSelect = page.locator('#add-channel').getByLabel('Section');
  await expect(sectionSelect.locator('option:checked')).toHaveText('No section');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Add channel to Gadget news' }).click();
  await expect(sectionSelect.locator('option:checked')).toHaveText('Gadget news');
  await page.locator('#add-channel').getByLabel('Channel', { exact: true }).fill('@second');
  await page.locator('.preview').getByRole('button', { name: 'Add' }).click();
  await expect(page.locator('h1')).toContainText('Second Channel');
  await expect(page.locator('#section-picker summary')).toHaveText('Gadget news');
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Delete channel' }).click();
  await expect(page).toHaveURL(/\/channels$/);

  // The section is analysis context and can be changed from the channel page.
  await page.goto((await page.getByRole('link', { name: /Demo Channel/ }).getAttribute('href'))!);
  const picker = page.locator('#section-picker');
  await expect(picker.locator('summary')).toHaveText('Gadget news');
  await analyze(page, page.locator('article.post').first());
  await expect(async () => {
    const requests = await (await page.request.get(`${FAKE}/control/requests`)).text();
    expect(requests).toContain('Channel section: Gadget news');
  }).toPass({ timeout: 15_000 });

  await picker.locator('summary').click();
  await page.getByRole('menuitemradio', { name: 'No section' }).click();
  await expect(page.locator('#toast')).toHaveText('Removed from section');
  await expect(page.locator('#section-picker summary')).toHaveText('No section');

  // The menu also creates a section and files the channel into it.
  await page.locator('#section-picker summary').click();
  await page.getByLabel('New section name').fill('Reading');
  await page.getByLabel('New section name').press('Enter');
  await expect(page.locator('#toast')).toHaveText('Moved to Reading');
  await expect(page.locator('#section-picker summary')).toHaveText('Reading');
  await page.locator('#section-picker summary').click();
  await page.getByRole('menuitemradio', { name: 'No section' }).click();
  await expect(page.locator('#section-picker summary')).toHaveText('No section');
});

test('favicons are served', async ({ page }) => {
  await page.goto('/channels');
  const hrefs = await page
    .locator('link[rel~=icon]')
    .evaluateAll((links) => links.map((link) => (link as HTMLLinkElement).href));
  expect(hrefs).toHaveLength(2);
  for (const href of [...hrefs, '/favicon.ico']) {
    const response = await page.request.get(href);
    expect(response.ok()).toBe(true);
    expect(response.headers()['content-type']).toMatch(/^image\//);
  }
});

/** A stored YouTube channel with one video, without touching YouTube. */
async function youtubeFixture(name: string, videoId: string, videoProvider?: string) {
  const url =
    process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test';
  if (!/^\/\w*_test$/.test(new URL(url).pathname)) throw new Error('Expected test database');
  const sql = createSql(url);
  try {
    const channels = new ChannelsRepo(sql);
    const channel = await channels.create({
      provider: 'youtube',
      externalId: name,
      handle: `@${name}`,
      title: name,
      url: `https://www.youtube.com/@${name}`,
      sectionId: null,
    });
    await channels.setHistoryCursor(channel.id, null);
    const posts = youtubePosts([
      {
        snippet: { title: 'Widget demo', description: '', publishedAt: '2026-01-01' },
        contentDetails: { videoId },
      },
    ]);
    await new PostsRepo(sql).insertMany(channel.id, posts);
    if (videoProvider) await channels.setMediaProvider(channel.id, videoProvider);
    return { channel, posts };
  } finally {
    await sql.end();
  }
}

test('YouTube analysis renders seek links in the summary and media details', async ({ page }) => {
  // Gemini keeps the free-text analysis; the default provider, Codex, would make an article.
  const { channel, posts } = await youtubeFixture('fixture', 'a-b_Cd01234', 'google-gemini');
  await page.route('https://i.ytimg.com/**', (route) => route.abort());
  await page.goto(`/channels/${channel.id}`);
  const card = page.locator('article.post').first();
  await analyze(page, card);
  await expect(card.locator('.summary')).toBeVisible({ timeout: 15_000 });
  await card.getByText('Media analysis', { exact: true }).click();
  for (const selector of ['.summary', '.media-item']) {
    const link = card.locator(selector).getByRole('link', { name: 'Play video at 02:03' });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', `${posts[0]!.url}&t=123s`);
    await expect(link).toHaveCSS('text-decoration-line', 'underline');
  }
  await expect(card.locator('.brief')).toHaveCount(0);
  const id = (await card.getAttribute('id'))!.replace('post-', '');
  expect((await page.request.get(`/posts/${id}/article`)).status()).toBe(404);
});

test('a YouTube video analyzed by Codex becomes an article with a frame', async ({ page }) => {
  const { channel, posts } = await youtubeFixture('articles', 'Zy_xW987654');
  const watchUrl = posts[0]!.url;
  await page.route('https://i.ytimg.com/**', (route) => route.abort());
  await page.goto(`/channels/${channel.id}`);
  const card = page.locator('article.post').first();
  await analyze(page, card);

  const brief = card.locator('.brief');
  await expect(brief.locator('.dek')).toHaveText(
    'A walkthrough of the widget, from init() to launch.',
    { timeout: 15_000 },
  );
  await expect(brief.locator('.dek code')).toHaveText('init()');
  await expect(brief.locator('.takeaways li')).toHaveText([
    'Setup Call init() first [2:03]',
    'Launch It ships next week [4:05]',
  ]);
  await expect(brief.getByRole('link', { name: 'Play video at 2:03' })).toHaveAttribute(
    'href',
    `${watchUrl}&t=123s`,
  );
  await expect(brief.locator('.audience')).toHaveText('Worth watching if you build widgets.');
  // Only configured categories are kept ("Gadgets" was renamed above).
  await expect(card.locator('.tag')).toHaveText(['Devices']);
  await expect(card.locator('.summary, .media-analysis')).toHaveCount(0);
  // One frame was copied from Media Ingest and is served by the app itself.
  const thumb = brief.locator('.frame-thumb img');
  await expect(thumb).toHaveCount(1);
  await expect(thumb).toHaveJSProperty('naturalWidth', 1);
  const frame = await page.request.get((await thumb.getAttribute('src'))!);
  expect(frame.headers()['content-type']).toBe('image/webp');
  expect(frame.headers()['cache-control']).toContain('immutable');
  expect((await page.request.get(`/frames/${'0'.repeat(64)}.webp`)).status()).toBe(404);

  const request = (
    (await (await page.request.get(`${FAKE}/control/requests`)).json()) as {
      path: string;
      body: { request?: { kind: string; provider: string; prompt: string } } | null;
    }[]
  ).findLast((r) => r.path === '/mi/v1/jobs')!.body!.request!;
  expect(request).toMatchObject({ kind: 'article', provider: 'codex' });
  expect(request.prompt).toMatch(/^Describe the video\n\n[\s\S]*`categories` array/);

  // The search index holds the plain-text rendering.
  // Leaving the field searches once more (`change`). Let that finish before following a link, or
  // its response lands during the navigation and the address stays on the channel.
  const search = page.getByLabel('Search posts');
  await search.fill('"ships next week"');
  const searched = page.waitForResponse((response) => response.url().includes('ships'));
  await search.blur();
  await searched;
  await expect(page.locator('.htmx-request')).toHaveCount(0);
  await expect(page.locator('article.post')).toHaveCount(1);

  expect((await page.request.post(`${FAKE}/control/media`, { data: { offline: true } })).ok()).toBe(
    true,
  );
  await brief.getByRole('link', { name: 'Page', exact: true }).click();
  await expect(page).toHaveURL(/\/posts\/\d+\/article$/);
  const article = page.locator('article.article');
  await expect(article.locator('h1')).toHaveText('How the widget is built');
  await expect(article.locator('.article-meta')).toContainText('articles');
  await expect(article.locator('.takeaways li')).toHaveCount(2);
  await expect(article.locator('h2')).toHaveText(['Building it [1:00]', 'A lost frame [3:20]']);
  await expect(article.getByRole('link', { name: 'Play video at 1:00' })).toHaveAttribute(
    'href',
    `${watchUrl}&t=60s`,
  );
  // Model text is never markup; only backticks become code.
  await expect(article.locator('section p').nth(1)).toHaveText(
    'Then <b>everything</b> else follows.',
  );
  await expect(article.locator('section p code')).toHaveText('init()');
  // The figure whose frame could not be copied was dropped; the article stayed.
  const figure = article.locator('figure');
  await expect(figure).toHaveCount(1);
  await expect(figure.locator('img')).toHaveAttribute('alt', 'Diagram');
  await expect(figure.locator('img')).toHaveAttribute('loading', 'lazy');
  await expect(figure.locator('img')).toHaveJSProperty('naturalWidth', 1);
  await expect(figure.locator('figcaption')).toHaveText('The build diagram [1:05]');
  await expect(article.locator('.audience')).toHaveText('Worth watching if you build widgets.');
  await expect(article.getByRole('link', { name: 'Watch the video' })).toHaveAttribute(
    'href',
    watchUrl,
  );
  // How it was made, and the way to the full transcript.
  await expect(article.locator('.article-meta')).toContainText('1 min read');
  await expect(article.locator('.article-footer .made')).toContainText(
    'Spoken language: English · Article by Codex (fake) · Transcript by YouTube manual captions',
  );
  const pageUrl = page.url();
  await article.getByRole('link', { name: 'Transcript', exact: true }).click();
  await expect(page).toHaveURL(/\/posts\/\d+\/transcript$/);
  const transcript = page.locator('article.transcript');
  await expect(transcript.locator('h2')).toHaveText(['Building it [1:00]']);
  await expect(transcript.locator('section p')).toHaveText([
    '[0:00] Welcome to the widget talk.',
    '[1:01] First we call init.',
  ]);
  const spoken = await page.request.get(`${page.url()}.md`);
  expect(await spoken.text()).toContain(`[1:01](${watchUrl}&t=61s) First we call init.`);

  // The Markdown twin and the read API serve the same article to agents.
  const origin = new URL(pageUrl).origin;
  // Asked for directly: a boosted navigation swaps the body only.
  expect(await (await page.request.get(pageUrl)).text()).toContain(
    `<link rel="alternate" type="text/markdown" href="${new URL(pageUrl).pathname}.md"`,
  );
  const twin = await page.request.get(`${pageUrl}.md`);
  expect(twin.headers()['content-type']).toBe('text/markdown; charset=utf-8');
  const markdown = await twin.text();
  expect(markdown).toContain('# How the widget is built\n');
  expect(markdown).toContain(`## Building it [1:00](${watchUrl}&t=60s)`);
  expect(markdown).toMatch(new RegExp(`!\\[Diagram\\]\\(${origin}/frames/[0-9a-f]{64}\\.webp\\)`));
  const negotiated = await page.request.get(pageUrl, { headers: { Accept: 'text/markdown' } });
  expect(await negotiated.text()).toBe(markdown);

  const api = (path: string, token?: string) =>
    page.request.get(`/api/v1${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  expect((await api('/posts')).status()).toBe(503);
  await page.goto('/admin');
  await saveSetting(page, 'api_token', 'agent-token');
  expect((await api('/posts')).status()).toBe(401);
  expect((await api('/posts', 'wrong')).status()).toBe(401);
  const listed = await api(`/posts?q=${encodeURIComponent('"ships next week"')}`, 'agent-token');
  expect(listed.status()).toBe(200);
  const list = (await listed.json()) as { posts: Record<string, unknown>[]; nextCursor: unknown };
  expect(list.nextCursor).toBeNull();
  // Both captioned Telegram articles have the same takeaway as the YouTube article.
  expect(list.posts.map((item) => item.url)).toEqual([
    'https://t.me/demo/25',
    'https://t.me/demo/20',
    watchUrl,
  ]);
  const youtube = list.posts[2]!;
  expect(youtube).toMatchObject({
    channel: { id: channel.id, title: 'articles', provider: 'youtube' },
    url: watchUrl,
    status: 'done',
    categories: ['Devices'],
    title: 'How the widget is built',
    brief: 'A walkthrough of the widget, from `init()` to launch.',
    hasArticle: true,
    links: { html: pageUrl, markdown: `${pageUrl}.md` },
  });
  const detail = (await (await api(`/posts/${youtube.id}`, 'agent-token')).json()) as {
    markdown: string;
    article: { sections: { figure?: { frameUrl: string } }[] };
  };
  expect(detail.markdown).toBe(markdown);
  const stored = await api(`/posts/${youtube.id}/transcript`, 'agent-token');
  expect(await stored.json()).toMatchObject({
    engine: 'YouTube manual captions',
    language: 'en',
    writer: 'codex',
    writerModel: 'fake',
    segments: [
      { startMs: 0, endMs: 5000 },
      { startMs: 61000, endMs: 66000 },
    ],
  });
  const frameUrl = detail.article.sections[0]!.figure!.frameUrl;
  expect((await page.request.get(frameUrl)).headers()['content-type']).toBe('image/webp');
  await page.goto(pageUrl);

  // The post's own page: its views, analysis and Media Ingest job, also after success.
  await article.getByRole('link', { name: 'Post', exact: true }).click();
  await expect(page).toHaveURL(/\/posts\/\d+$/);
  const postView = page.locator('#post-view');
  await expect(postView.locator('h1')).toHaveText('How the widget is built');
  await expect(
    postView.getByRole('link', { name: 'Media Ingest job', exact: true }),
  ).toHaveAttribute('href', /^\/media-jobs\//);
  await expect(postView.locator('.facts')).toContainText('Codex (fake)');
  const postUrl = page.url();

  // Jobs → Finished lists it and leads back to it.
  await page.goto('/jobs');
  await page.getByRole('link', { name: 'Finished', exact: true }).click();
  await expect(page).toHaveURL(/\/jobs\/finished$/);
  await page.locator('.job-title', { hasText: 'How the widget is built' }).first().click();
  await expect(page).toHaveURL(postUrl);

  // The feed lists the posts of every channel; its filters live in the address.
  await page.goto('/');
  await expect(page.locator('article.post .post-channel').first()).toBeVisible();
  await page.getByLabel('Status').selectOption('done');
  await expect(page).toHaveURL(/\?status=done$/);
  await expect(page.locator('article.post').first()).toHaveAttribute('data-status', 'done');
  await page.reload();
  await expect(page.getByLabel('Status')).toHaveValue('done');
  await expect(page.locator('.posts .day').first()).toBeVisible();

  // Readable measure on a phone: no horizontal scrolling.
  await page.goto(pageUrl);
  await page.setViewportSize({ width: 375, height: 700 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.goto(postUrl);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.goto('/');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('a saved web page lands in Unsorted or a new collection and becomes an article', async ({
  page,
}) => {
  const jobRequests = async () =>
    (
      (await (await page.request.get(`${FAKE}/control/requests`)).json()) as {
        path: string;
        body: { request?: { kind: string; source: { kind: string; uri: string } } } | null;
      }[]
    ).filter((r) => r.path === '/mi/v1/jobs');
  const dialog = page.locator('#add-channel');
  const openWebTab = async () => {
    await page.goto('/channels');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await dialog.getByText('Web', { exact: true }).click();
  };

  await openWebTab();
  await dialog.getByLabel('Channel', { exact: true }).fill('ftp://pages.test/a');
  await expect(dialog.locator('#preview .error')).toHaveText(
    'Only http and https links can be saved',
  );
  await dialog.getByLabel('Channel', { exact: true }).fill('pages.test/talk-1#intro');
  const preview = dialog.locator('.preview');
  await expect(preview.locator('.link-label')).toHaveText('pages.test/talk-1');
  // The prompt it is analyzed with can be changed for this link.
  const linkPrompt = dialog.getByLabel('Video prompt');
  await expect(linkPrompt).toHaveValue('Describe the video');
  await linkPrompt.fill('Outline the talk');
  // Only a new collection takes a name and a section.
  await expect(dialog.getByLabel('Collection name')).toBeHidden();
  await expect(dialog.getByLabel('Section')).toBeHidden();
  await preview.getByRole('button', { name: 'Save and analyze' }).click();
  await expect(page).toHaveURL(/\/channels\/\d+#post-\d+$/);
  await expect(page.locator('h1')).toHaveText('Unsorted');
  await expect(page.getByRole('button', { name: 'Check for new posts' })).toHaveCount(0);
  const card = page.locator('article.post');
  await expect(card).toHaveCount(1);
  await expect(card.locator('.links')).toHaveText('pages.test/talk-1');
  // Saved means analyzed: the page's video became an article, fetched by Media Ingest.
  await expect(card.locator('.brief .dek')).toHaveText(
    'A walkthrough of the widget, from init() to launch.',
    { timeout: 15_000 },
  );
  expect((await jobRequests()).at(-1)!.body!.request).toMatchObject({
    kind: 'article',
    source: { kind: 'http', uri: 'https://pages.test/talk-1' },
  });
  expect((await mediaPrompts(page)).at(-1)).toMatch(/^Outline the talk\n/);
  await card.locator('.brief').getByRole('link', { name: 'Page', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Open the original' })).toHaveAttribute(
    'href',
    'https://pages.test/talk-1',
  );

  await openWebTab();
  await dialog.getByLabel('Channel', { exact: true }).fill('https://pages.test/talk-2');
  await dialog.getByLabel('Collection', { exact: true }).selectOption('new');
  await dialog.getByLabel('Collection name').fill('Speech course');
  await dialog.getByLabel('Section').selectOption({ index: 1 });
  await preview.getByRole('button', { name: 'Save and analyze' }).click();
  await expect(page.locator('h1')).toHaveText('Speech course');
  await expect(page.locator('article.post .brief .dek')).toBeVisible({ timeout: 15_000 });

  // Saving a link the collection holds opens it without analyzing it again.
  const jobs = (await jobRequests()).length;
  await page.getByRole('button', { name: 'Add link' }).click();
  await page.getByLabel('Link', { exact: true }).fill('pages.test/talk-2');
  await page.locator('#add-link').getByRole('button', { name: 'Save and analyze' }).click();
  await expect(page.locator('#toast')).toHaveText('Already in this collection');
  await expect(page.locator('#add-link')).not.toBeVisible();
  await expect(page.locator('article.post')).toHaveCount(1);
  expect((await jobRequests()).length).toBe(jobs);
  // A new link shows up on top and is analyzed with the collection's own prompt.
  await page.getByRole('button', { name: 'Prompts' }).click();
  await savePrompt(page.locator('#prompts-dialog'), 'Audio', { prompt: 'Describe the audio' });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Add link' }).click();
  await page.getByLabel('Link', { exact: true }).fill('https://pages.test/episode.mp3');
  // The dialog shows the collection's prompt for what the link is.
  const added = page.locator('#add-link');
  await expect(added.getByLabel('Audio prompt')).toHaveValue('Describe the audio');
  await page.locator('#add-link').getByRole('button', { name: 'Save and analyze' }).click();
  await expect(added).not.toBeVisible();
  await expect(added.locator('.prompt-field')).toHaveCount(0);
  await expect(page.locator('article.post')).toHaveCount(2);
  const episode = page.locator('article.post').first();
  await expect(episode.locator('.links')).toHaveText('pages.test/episode.mp3');
  await expect(episode.locator('.summary')).toHaveText('Video shows a widget demo.', {
    timeout: 15_000,
  });
  expect((await jobRequests()).at(-1)!.body!.request).toMatchObject({
    kind: 'understanding',
    source: { kind: 'http', uri: 'https://pages.test/episode.mp3' },
  });
  expect((await mediaPrompts(page)).at(-1)).toMatch(/^Describe the audio\n/);

  await page.getByRole('button', { name: 'Rename collection' }).click();
  await page.getByLabel('Collection name').fill('Accent course');
  await page.locator('#rename-collection').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('h1')).toHaveText('Accent course');

  // Collections are listed with the channels, without a follow switch or a check status.
  await page.goto('/channels');
  for (const name of ['Unsorted', 'Accent course']) {
    const row = page.locator('.channel-row', { hasText: name });
    await expect(row.locator('.stats')).toHaveText(name === 'Unsorted' ? '1/1' : '2/2');
    await expect(row.locator('.switch, .dot')).toHaveCount(0);
  }
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.getByText('Web', { exact: true }).click();
  await dialog.getByLabel('Channel', { exact: true }).fill('pages.test/talk-3');
  await expect(dialog.getByLabel('Collection', { exact: true }).locator('option')).toHaveText([
    'Unsorted',
    'Accent course',
    'New collection…',
  ]);
  // Another collection brings its own prompt, unless the shown one was edited.
  const collection = dialog.getByLabel('Collection', { exact: true });
  await dialog.getByLabel('Channel', { exact: true }).fill('pages.test/talk-3.mp3');
  await expect(dialog.getByLabel('Audio prompt')).toHaveValue('');
  await collection.selectOption('Accent course');
  await expect(dialog.getByLabel('Audio prompt')).toHaveValue('Describe the audio');
  await dialog.getByLabel('Audio prompt').fill('Mine');
  const refreshed = page.waitForResponse('**/links/prompts');
  await collection.selectOption('Unsorted');
  await refreshed;
  await expect(dialog.locator('.link-prompts.htmx-request')).toHaveCount(0);
  await expect(dialog.getByLabel('Audio prompt')).toHaveValue('Mine');
});

test('saved links are named, grouped by site in Unsorted, found by name and moved', async ({
  page,
}) => {
  const dialog = page.locator('#add-channel');
  await page.goto('/channels');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.getByText('Web', { exact: true }).click();
  await dialog.getByLabel('Channel', { exact: true }).fill('pages.test/talk-1');
  await dialog.getByLabel('Name', { exact: true }).fill('Day one');
  await dialog.locator('.preview').getByRole('button', { name: 'Save and analyze' }).click();
  await expect(page.locator('h1')).toHaveText('Unsorted');
  await expect(page.locator('article.post .post-title')).toHaveText('Day one');

  // A second site: Unsorted now groups its links by site, each loaded when opened.
  await page.getByRole('button', { name: 'Add link' }).click();
  await page.getByLabel('Link', { exact: true }).fill('https://www.other.test/clip.mp4');
  await page.locator('#add-link').getByRole('button', { name: 'Save and analyze' }).click();
  const groups = page.locator('.site-group > summary');
  await expect(groups).toHaveText(['other.test1', 'pages.test1']);
  await expect(page.locator('article.post')).toHaveCount(0);
  await page.locator('.site-group > summary', { hasText: 'pages.test' }).click();
  const card = page.locator('article.post');
  await expect(card.locator('.post-title')).toHaveText('Day one');

  // The name is searchable.
  await page.getByLabel('Search posts').fill('day');
  await expect(page.locator('.site-group')).toHaveCount(0);
  await expect(card).toHaveCount(1);
  await page.getByLabel('Search posts').fill('');
  await expect(groups).toHaveCount(2);

  // Rename and move to a new collection: the card leaves Unsorted.
  await page.locator('.site-group > summary', { hasText: 'pages.test' }).click();
  await card.getByRole('button', { name: 'Edit link' }).click();
  const edit = page.locator('dialog[open]');
  await expect(edit.getByLabel('Name', { exact: true })).toHaveValue('Day one');
  await edit.getByLabel('Name', { exact: true }).fill('Intensive, day 1');
  await edit.getByLabel('Collection', { exact: true }).selectOption('new');
  await edit.getByLabel('Collection name').fill('Speech course');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#toast')).toHaveText('Moved to Speech course');
  await expect(page.locator('dialog[data-modal]')).toHaveCount(0);
  await expect(card).toHaveCount(0);

  await page.goto('/channels');
  await page.locator('.channel-row', { hasText: 'Speech course' }).click();
  await expect(page.locator('h1')).toHaveText('Speech course');
  await expect(card.locator('.post-title')).toHaveText('Intensive, day 1');
  // Renaming in place keeps the card; an empty name falls back to the link.
  await card.getByRole('button', { name: 'Edit link' }).click();
  await expect(edit.getByLabel('Collection', { exact: true })).toHaveValue(/^\d+$/);
  await edit.getByLabel('Name', { exact: true }).fill('');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(card).toHaveCount(1);
  // No given name: the card is headed by its article's title, if any.
  await expect(card.locator('.post-title:not(.post-headline)')).toHaveCount(0);
  await expect(card.locator('.links')).toHaveText('pages.test/talk-1');

  // Unsorted, down to one site, lists its link without groups.
  await page.goto('/channels');
  await page.locator('.channel-row', { hasText: 'Unsorted' }).click();
  await expect(page.locator('.site-group')).toHaveCount(0);
  await expect(card.locator('.links')).toHaveText('other.test/clip.mp4');
});

test.afterEach(async ({ request }) => {
  await request.post(`${FAKE}/control/media`, { data: { offline: false } });
});

test('cross-site writes are rejected', async ({ page }) => {
  const response = await page.request.post('/admin/settings/media_ingest_url', {
    form: { value: 'https://evil.example' },
  });
  expect(response.status()).toBe(403);
});

test('Telegram mixed album keeps image findings and separates both video clocks', async ({
  page,
}) => {
  await page.goto('/admin');
  await savePrompt(page.locator('section.card').first(), 'Image', { prompt: 'Read the chart' });
  const url =
    process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test';
  if (!/^\/\w*_test$/.test(new URL(url).pathname)) throw new Error('Expected test database');
  const sql = createSql(url);
  try {
    const channels = new ChannelsRepo(sql);
    const channel = await channels.create({
      provider: 'telegram',
      externalId: '-100123456',
      handle: '@album',
      title: 'Album',
      url: 'https://t.me/album',
      sectionId: null,
    });
    await channels.setHistoryCursor(channel.id, null);
    const { inserted } = await new PostsRepo(sql).insertMany(channel.id, [
      {
        externalId: 'album:123',
        text: 'Album caption',
        publishedAt: new Date(),
        links: [],
        url: channel.url + '/1',
        media: (['video', 'image', 'video'] as const).map((contentType, i) => ({
          contentType,
          url: channel.url + '/' + (i + 1),
          source: { kind: 'telegram', uri: `tg://chat/-100123456/${i + 1}` },
        })),
      },
    ]);
    await page.goto('/channels/' + channel.id);
    const card = page.locator('article.post');
    await analyze(page, card);
    await expect(card.locator('.summary')).toHaveText('TLDR: Album caption with video.', {
      timeout: 15000,
    });
    await card.getByText('Media analysis', { exact: true }).click();
    await expect(card.locator('.media-item')).toHaveCount(1);
    await page.goto('/posts/' + inserted[0]!.id + '/article');
    await expect(page.locator('article.article h2')).toHaveCount(4);
    await expect(page.locator('article.article .dek')).toHaveCSS('white-space', 'pre-wrap');
    const markdown = await (
      await page.request.get('/posts/' + inserted[0]!.id + '/article.md')
    ).text();
    expect(markdown).toContain('## Original text\n\nAlbum caption');
    expect(markdown).toContain('## Attachment 2 (image)\n\nVideo shows a widget demo.');
    expect(markdown).not.toContain('## Attachment 1');
    await expect(page.getByRole('link', { name: /Video [12] job/ })).toHaveCount(2);
    await page.getByRole('navigation', { name: 'Views' }).getByText('Transcript').click();
    await expect(page.locator('article.transcript h2')).toHaveText([
      'Video 1 [0:00]',
      'Video 2 [0:00]',
    ]);
    await expect(page.locator('article.transcript section')).toHaveCount(2);
  } finally {
    await sql.end();
  }
});

async function query(run: (sql: ReturnType<typeof createSql>) => Promise<unknown>) {
  const url =
    process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test';
  if (!/^\/\w*_test$/.test(new URL(url).pathname)) throw new Error('Expected test database');
  const sql = createSql(url);
  try {
    await run(sql);
  } finally {
    await sql.end();
  }
}

test('each section has digests of its own, with images, a list of past ones and unread marks', async ({
  page,
}) => {
  await query(
    (db) => db`with section as (
        insert into sections (name, position) values ('Digested', 98), ('Trading desk', 99)
        returning id, name)
      update channels set section_id = section.id from section
      where title = 'Album' and section.name = 'Digested'`,
  );

  await page.goto('/digests');
  await page.getByRole('link', { name: 'choose sections and times' }).click();
  await expect(page).toHaveURL(/\/admin#digests$/);
  const row = (name: string) => page.locator('.digest-row', { hasText: name });
  const setUp = async (name: string, times: string[]) => {
    const form = row(name);
    await form.locator('summary').click();
    for (const [index, time] of times.entries()) {
      if (index > 0) await form.getByRole('button', { name: 'Add a time' }).click();
      await form.getByLabel('Time', { exact: true }).last().fill(time);
    }
    await form.getByLabel('Prompt').fill('Write a digest');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#toast')).toHaveText(`${name} digest saved`);
  };
  // The browser's zone, the text prompt's agent and a prompt for the topic are suggested.
  const trading = row('Trading desk');
  await trading.locator('summary').click();
  await expect(trading.getByLabel('Time zone')).not.toHaveValue('');
  await expect(trading.getByLabel('Model')).toHaveValue('fake-model');
  await expect(trading.getByLabel('Prompt')).toHaveValue(/## Setups/);
  await trading.locator('summary').click();
  await setUp('Trading desk', ['06:45']);
  await setUp('Digested', ['20:30', '08:00']);
  await expect(row('Digested').locator('summary')).toContainText(
    '08:00, 20:30 · Claude Code · fake-model',
  );
  await row('Digested').getByRole('button', { name: 'Remove this time' }).first().click();
  await row('Digested').getByRole('button', { name: 'Save' }).click();
  await expect(row('Digested').locator('summary')).toContainText(/Digested\s*20:30 · /);

  await page.getByRole('link', { name: 'Digest', exact: true }).click();
  const tabs = page.getByRole('navigation', { name: 'Sections' });
  await expect(tabs.getByRole('link')).toHaveText(['Overview', 'Digested', 'Trading desk']);
  await tabs.getByRole('link', { name: 'Trading desk' }).click();
  await expect(page.locator('.empty-state')).toContainText(/The first digest comes .*06:45/);
  // The gear leads to this section's settings, opened.
  await page.getByRole('link', { name: 'Digest settings' }).click();
  await expect(row('Trading desk')).toHaveAttribute('open', '');
  await expect(row('Trading desk').getByLabel('Prompt')).toBeInViewport();
  await expect(row('Digested')).not.toHaveAttribute('open', '');

  await page.getByRole('link', { name: 'Digest', exact: true }).click();
  await tabs.getByRole('link', { name: 'Digested' }).click();
  await page.getByRole('button', { name: 'New digest' }).click();
  await expect(page).toHaveURL(/\/digests\/\d+$/);
  const digest = page.locator('#digest-view');
  await expect(digest).toHaveAttribute('data-status', 'done');
  await expect(digest.locator('h1')).toHaveText('Widgets arrive');
  await expect(digest.locator('li').first()).toHaveText(/^Widgets ship\s*$/);
  // A stored video frame and a picture copied from Telegram; an unknown image is left out.
  await expect(digest.locator('figure')).toHaveCount(2);
  await expect(digest.locator('figcaption')).toHaveText([/^The build/, /^The chart/]);
  await expect(digest.locator('img').nth(0)).toHaveAttribute('src', /^\/frames\/\w+\.webp$/);
  const picture = digest.locator('img').nth(1);
  await expect(picture).toHaveAttribute('src', /^\/pictures\/\w+\.jpg$/);
  const served = await page.request.get((await picture.getAttribute('src'))!);
  expect(served.headers()['content-type']).toBe('image/jpeg');
  await digest.getByText('1 source').click();
  await expect(digest.locator('.digest-sources')).toContainText('Album caption');
  const first = page.url();

  // With nothing new there is no next digest, but this one can be written again in full.
  await page.getByRole('button', { name: 'New digest' }).click();
  await expect(page.locator('#toast')).toContainText('Nothing new since the last digest');
  await expect(page).toHaveURL(first);
  await digest.getByRole('button', { name: 'Regenerate' }).click();
  await expect(digest).toHaveAttribute('data-status', 'done');
  await expect(digest.locator('h1')).toHaveText('Widgets arrive');
  await expect(digest.locator('figure')).toHaveCount(2);

  // The next digest knows the first one, which stays one click away.
  await query(
    (db) => db`insert into posts (channel_id, external_id, published_at, text, url, status, summary)
      select id, 'later', now(), 'Later', 'https://x.test', 'done', 'More widgets'
      from channels where title = 'Album'`,
  );
  await page.getByRole('button', { name: 'New digest' }).click();
  await expect(page).not.toHaveURL(first);
  await expect(digest.locator('h1')).toHaveText('Widgets again');
  await page.reload();
  const list = page.getByRole('navigation', { name: 'Digested digests' });
  await expect(list.getByRole('link')).toHaveText([/Widgets again/, /Widgets arrive/]);
  await expect(list).toContainText(/Next .*20:30/);
  await list.getByRole('link', { name: /Widgets arrive/ }).click();
  await expect(page).toHaveURL(first);
  await expect(list.locator('[aria-current=page]')).toContainText('Widgets arrive');
  await page.getByRole('navigation', { name: 'Other digests' }).getByRole('link').click();
  await expect(digest.locator('h1')).toHaveText('Widgets again');
  await digest.locator('.cite').last().click();
  await expect(page).toHaveURL(first);

  // A digest written while nobody looks is unread until it is opened.
  await digest.getByRole('button', { name: 'Regenerate' }).click();
  await expect(digest).toHaveAttribute('data-status', 'done');
  await query((db) => db`update digests set read_at = null where id = ${first.split('/').at(-1)!}`);
  await tabs.getByRole('link', { name: 'Overview' }).click();
  await expect(tabs.getByLabel('Unread')).toHaveCount(1);
  const cards = page.locator('.digest-card');
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText('Widgets ship');
  await expect(cards.first()).not.toContainText('They are built');
  await expect(cards.first().locator('.frame-thumb img')).toHaveCount(0);
  await page.goto(first);
  await expect(tabs.getByLabel('Unread')).toHaveCount(0);
  await page.reload();
  await expect(tabs.getByLabel('Unread')).toHaveCount(0);

  await page.setViewportSize({ width: 360, height: 700 });
  await expect(list.locator('[aria-current=page]')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  page.once('dialog', (dialog) => void dialog.accept());
  await digest.getByRole('button', { name: 'Delete digest' }).click();
  await expect(page).toHaveURL(/\/digests\/sections\/\d+$/);
  await expect(list.getByRole('link')).toHaveCount(1);

  await page.goto('/admin');
  await row('Digested').locator('summary').click();
  page.once('dialog', (dialog) => void dialog.accept());
  await row('Digested').getByRole('button', { name: 'Reset prompt' }).click();
  await expect(row('Digested').getByLabel('Prompt')).toHaveValue(/## What's new/);
  page.once('dialog', (dialog) => void dialog.accept());
  await row('Digested').getByRole('button', { name: 'Turn off' }).click();
  await expect(row('Digested').locator('summary')).toContainText('Off');
  // What was written stays.
  await page.goto('/digests');
  await expect(cards.first()).toContainText('Widgets again');
});

test('a showcase is made from a channel, designed in the browser and shown where it publishes', async ({
  page,
}) => {
  await page.goto('/showcases');
  await page.getByRole('button', { name: 'New' }).click();
  const dialog = page.locator('#new-showcase');
  await dialog.getByLabel('Subdomain').fill('Not A Slug');
  await expect(dialog.locator('.slug-feedback.error')).toBeVisible();
  await dialog.getByLabel('Subdomain').fill('e2e-site');
  await expect(dialog.locator('.slug-feedback.ok')).toHaveText('e2e-site');
  const source = dialog.getByLabel('Channel').first();
  const channelId = await source.locator('option:not([disabled])').first().getAttribute('value');
  await source.selectOption(channelId);
  // A second source row is added and removed in the browser.
  await dialog.getByRole('button', { name: 'Add a source' }).click();
  await expect(dialog.locator('.source-rows [data-row]')).toHaveCount(2);
  await dialog.locator('.source-rows [data-row]').last().getByLabel('Remove').click();
  // Enter presses the first submit button: the plain Create, which asks no agent.
  await expect(dialog.getByRole('button', { name: 'Create', exact: true })).toBeVisible();
  await dialog.getByLabel('Site name').press('Enter');
  await expect(page).toHaveURL(/\/showcases\/\d+\/design$/);
  await expect(page.locator('#draft-status')).not.toHaveAttribute('data-status');

  // A preset fills in its colors; home blocks are added and moved before saving.
  const form = page.locator('#design-form');
  await form.getByLabel('Preset').selectOption('forest');
  await expect(form.getByLabel('Accent', { exact: true })).toHaveValue('#2f6b3f');
  const blocks = form.locator('.home-row');
  const before = await blocks.count();
  await form.getByRole('button', { name: 'Add a block' }).click();
  await blocks.last().getByLabel('Block').selectOption('search');
  await blocks.last().getByLabel('Move up').click();
  await expect(blocks.nth(before - 1).getByLabel('Block')).toHaveValue('search');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#toast')).toHaveText('Design saved');
  await page.reload();
  await expect(blocks).toHaveCount(before + 1);
  await expect(form.getByLabel('Preset')).toHaveValue('forest');
  await expect(page.locator('.revision-number')).toHaveCount(2);

  // An unreadable color is refused, with the reason and what was chosen still in the form.
  await form.getByLabel('Text', { exact: true }).fill('#fafafa');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.issues')).toContainText('site.theme.color.text');
  await expect(form.getByLabel('Text', { exact: true })).toHaveValue('#fafafa');

  // The channel leads to its showcase; without a public app the publisher says why it waits.
  await page.goto(`/channels/${channelId}`);
  await page.getByRole('link', { name: 'Showcase e2e-site' }).click();
  await expect(page.locator('.showcase-title')).toHaveText('e2e-site');
  // Preview asks for its link with a write, and the link takes the button's place. No public app
  // runs here, so the answer is given in its stead.
  const asked: string[] = [];
  await page.route('**/showcases/*/preview', async (route) => {
    const request = route.request();
    asked.push(`${request.method()} ${request.headers()['hx-request']}`);
    await route.fulfill({
      contentType: 'text/html',
      body: '<a class="btn" href="https://e2e-site.e2e.invalid/?preview=t" target="_blank" rel="noopener noreferrer">Open preview</a>',
    });
  });
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByRole('link', { name: 'Open preview' })).toHaveAttribute(
    'target',
    '_blank',
  );
  await expect(page.getByRole('button', { name: 'Preview' })).toHaveCount(0);
  expect(asked).toEqual(['POST true']);
  await page.unroute('**/showcases/*/preview');
  await page.goto('/jobs/publishing');
  await expect(page.locator('#publishing-board')).toContainText('Paused: unconfigured');

  // The ingest key is for one address: a path may change under it, another origin starts without.
  await page.goto('/admin');
  const setting = (id: string) => page.locator('form.setting', { has: page.locator(`#${id}`) });
  const key = setting('showcase_ingest_key');
  await saveSetting(page, 'showcase_url', 'https://ingest.e2e.invalid/api');
  await saveSetting(page, 'showcase_ingest_key', 'e2e-key');
  await saveSetting(page, 'showcase_url', 'https://ingest.e2e.invalid/v2');
  await expect(key.locator('.dot.on')).toBeVisible();
  await saveSetting(page, 'showcase_url', 'https://elsewhere.e2e.invalid/v2');
  await expect(key.locator('input[name=value]')).toHaveAttribute('placeholder', 'Not set');
  await expect(key.locator('.dot.on')).toHaveCount(0);
  await expect(page.locator('#toast')).toContainText('Ingest key cleared');
  await page.reload();
  await expect(key.locator('input[name=value]')).toHaveAttribute('placeholder', 'Not set');
  await expect(setting('showcase_url').locator('input[name=value]')).toHaveValue(
    'https://elsewhere.e2e.invalid/v2',
  );
  await setting('showcase_url').getByRole('button', { name: 'Clear Showcase URL' }).click();
  await expect(setting('showcase_url').locator('.dot.on')).toHaveCount(0);
});
