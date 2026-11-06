import { type Locator, type Page, expect, test } from '@playwright/test';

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
  values: { provider: string; model?: string; prompt: string },
) {
  const row = scope.locator('details.prompt-row', { hasText: type });
  await row.locator('summary').click();
  await row.locator('select[name=provider]').selectOption(values.provider);
  if (values.model) await row.locator('input[name=model]').fill(values.model);
  await row.locator('textarea[name=prompt]').fill(values.prompt);
  await row.getByRole('button', { name: 'Save' }).click();
}

async function mediaPrompts(page: Page): Promise<string[]> {
  const requests: { path: string; body: { request?: { prompt: string } } | null }[] = await (
    await page.request.get(`${FAKE}/control/requests`)
  ).json();
  return requests.filter((r) => r.path === '/mi/v1/jobs').map((r) => r.body!.request!.prompt);
}

test('admin configures integrations, categories and global prompts', async ({ page }) => {
  await page.goto('/admin');
  await saveSetting(page, 'media_ingest_token', 'media-token');
  await saveSetting(page, 'openai_api_key', 'llm-key');
  await saveSetting(page, 'openai_base_url', `${FAKE}/llm`);

  const categories = page.locator('#categories');
  await categories.getByPlaceholder('New category').fill('Gadgets');
  await categories.getByPlaceholder('Description').last().fill('Devices and hardware');
  await categories.getByRole('button', { name: 'Add category' }).click();
  await expect(categories.locator('input[name=name]').first()).toHaveValue('Gadgets');

  await page.reload();
  const prompts = page.locator('section.card').first();
  await savePrompt(prompts, 'Text', {
    provider: 'openai',
    model: 'fake-model',
    prompt: 'Summarize the post',
  });
  await savePrompt(prompts, 'Video', { provider: 'codex', prompt: 'Describe the video' });
  await expect(prompts.locator('details.prompt-row', { hasText: 'Text' })).toContainText(
    'fake-model',
  );
  await expect(prompts.locator('details.prompt-row', { hasText: 'Video' })).toContainText('Codex');

  // Secrets are never rendered back.
  await page.reload();
  await expect(page.locator('#media_ingest_token')).toHaveValue('');
  expect(await page.content()).not.toContain('media-token');
});

test('adding a channel previews its latest posts', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Add' }).click();
  await page.getByLabel('Channel').fill('@nobody');
  await expect(page.locator('#preview .error')).toBeVisible();

  await page.getByLabel('Channel').fill('@demo');
  const preview = page.locator('.preview');
  await expect(preview).toContainText('Demo Channel');
  await expect(preview.locator('.preview-posts li')).toHaveCount(10);

  await preview.getByRole('button', { name: 'Add' }).click();
  await expect(page).toHaveURL(/\/channels\/\d+$/);
  await expect(page.locator('h1')).toContainText('Demo Channel');
});

test('channel view pages through history and filters', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Demo Channel/ }).click();
  await expect(page.locator('article.post')).toHaveCount(20);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.locator('article.post')).toHaveCount(25);
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);

  await page.getByLabel('Search posts').fill('widget 7');
  await expect(page.locator('article.post')).toHaveCount(1);
  await expect(page.locator('article.post')).toContainText('Widget update 7');
});

test('analyzing a post combines media and text analysis', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Demo Channel/ }).click();
  const post = page.locator('article.post', { hasText: 'Widget update 25' });
  await post.getByRole('button', { name: 'Analyze' }).click();
  await expect(post.locator('.summary')).toHaveText('TLDR: Widget update 25 with video.', {
    timeout: 15_000,
  });
  await expect(post.locator('.tag')).toHaveText('Gadgets');
  await expect(post.locator('.chip.done')).toHaveCount(1);
  expect(await mediaPrompts(page)).toContain('Describe the video');
});

test('channel prompts override global ones', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: /Demo Channel/ }).click();
  await page.getByRole('button', { name: 'Prompts' }).click();
  const dialog = page.locator('#prompts-dialog');
  const video = dialog.locator('details.prompt-row', { hasText: 'Video' });
  await expect(video).toContainText('Global');
  await savePrompt(dialog, 'Video', { provider: 'google-gemini', prompt: 'Channel video prompt' });
  await expect(dialog.locator('details.prompt-row', { hasText: 'Video' })).toContainText(
    'Override',
  );
  await page.keyboard.press('Escape');

  const post = page.locator('article.post', { hasText: 'Widget update 20' });
  await post.getByRole('button', { name: 'Analyze' }).click();
  await expect(post.locator('.summary')).toBeVisible({ timeout: 15_000 });
  expect(await mediaPrompts(page)).toContain('Channel video prompt');
});

test('auto-follow analyzes new posts automatically', async ({ page }) => {
  await page.goto('/');
  const toggle = page.getByRole('switch', { name: 'Auto-follow' });
  await toggle.click();
  await expect(page.getByRole('switch', { name: 'Auto-follow' })).toHaveAttribute(
    'aria-checked',
    'true',
  );

  await page.request.post(`${FAKE}/control/telegram/messages`, {
    data: { text: 'Fresh gadget launch' },
  });
  await page.goto((await page.getByRole('link', { name: /Demo Channel/ }).getAttribute('href'))!);
  await expect(async () => {
    await page.reload();
    await expect(page.locator('article.post').first().locator('.summary')).toHaveText(
      'TLDR: Fresh gadget launch.',
      { timeout: 1000 },
    );
  }).toPass({ timeout: 20_000 });
});

test('sync fills bursts larger than one page', async ({ page }) => {
  for (let i = 0; i < 25; i++) {
    await page.request.post(`${FAKE}/control/telegram/messages`, { data: { text: `Burst ${i}` } });
  }
  await page.goto('/');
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

  await page.goto('/');
  await page.goto((await page.getByRole('link', { name: /Demo Channel/ }).getAttribute('href'))!);
  await page.getByLabel('Category').selectOption('Devices');
  await expect(page.locator('article.post').first().locator('.tag')).toHaveText('Devices');
});

test('channels are grouped into sections that give analysis context', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'New section' }).click();
  const dialog = page.locator('#new-section');
  await dialog.getByLabel('Section name').fill('Gadget news');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).not.toBeVisible();

  const section = page.locator('.channel-group', { has: page.locator('input.group-name') });
  await expect(section.locator('input.group-name')).toHaveValue('Gadget news');
  await page
    .locator('.channel-row', { hasText: 'Demo Channel' })
    .dragTo(section.locator('.channel-list'));
  await expect(section.locator('.channel-row')).toContainText('Demo Channel');
  await page.reload();
  await expect(section.locator('.channel-row')).toContainText('Demo Channel');

  await page.goto((await page.getByRole('link', { name: /Demo Channel/ }).getAttribute('href'))!);
  const select = page.getByLabel('Section', { exact: true });
  await expect(select.locator('option:checked')).toHaveText('Gadget news');
  await page
    .locator('article.post')
    .first()
    .getByRole('button', { name: /analyze/i })
    .click();
  await expect(async () => {
    const requests = await (await page.request.get(`${FAKE}/control/requests`)).text();
    expect(requests).toContain('Channel section: Gadget news');
  }).toPass({ timeout: 15_000 });

  await select.selectOption('');
  await expect(page.locator('#toast')).toHaveText('Moved to Channels');
});

test('cross-site writes are rejected', async ({ page }) => {
  const response = await page.request.post('/admin/settings/openai_base_url', {
    form: { value: 'https://evil.example' },
  });
  expect(response.status()).toBe(403);
});
