import { expect, type Page, test } from '@playwright/test';

async function mockModels(page: Page, delayClaude?: Promise<void>) {
  await page.route('**/llm/models?*', async (route) => {
    const provider = new URL(route.request().url()).searchParams.get('provider');
    if (provider === 'claude-code') await delayClaude;
    await route.fulfill({
      contentType: 'text/html',
      body: `<option value="${provider}-model"></option>`,
    });
  });
}

test('changing provider after boosted navigation drops the old model and suggestions', async ({
  page,
}) => {
  await mockModels(page);
  await page.goto('/');
  await page.getByRole('link', { name: 'Admin' }).click();
  const fields = page
    .locator('details.prompt-row')
    .filter({ has: page.locator('input[name=model]') })
    .first();
  await fields.locator('summary').click();
  const provider = fields.getByLabel('Provider');
  const model = fields.getByLabel('Model');
  const option = fields.locator('datalist option');
  await provider.selectOption('claude-code');
  await expect(option).toHaveAttribute('value', 'claude-code-model');
  await model.fill('claude-code-model');
  await provider.selectOption('codex');
  await expect(option).toHaveAttribute('value', 'codex-model');
  await expect(model).toHaveValue('');
});

test('a slow model lookup cannot block the next provider', async ({ page }) => {
  const slow = Promise.withResolvers<void>();
  await mockModels(page, slow.promise);
  try {
    await page.goto('/showcases');
    await page.getByRole('button', { name: 'New' }).click();
    const fields = page.locator('#new-showcase details.prompt-row');
    await fields.locator('summary').click();
    const provider = fields.getByLabel('Provider');
    const option = fields.locator('datalist option');
    await provider.selectOption('codex');
    await expect(option).toHaveAttribute('value', 'codex-model');
    const pending = page.waitForRequest('**/llm/models?provider=claude-code');
    await provider.selectOption('claude-code');
    await pending;
    await expect(option).toHaveCount(0);
    await provider.selectOption('codex');
    await expect(option).toHaveAttribute('value', 'codex-model');
  } finally {
    slow.resolve();
  }
});
