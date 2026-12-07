import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { UserError } from '../../lib/errors.js';
import { SETTINGS, type SettingKey, settingDefinition } from '../../settings/definitions.js';
import type { SettingsStore } from '../../settings/settings-store.js';
import type { WebDeps } from '../deps.js';
import { formFields, intParam, renderPage } from '../http-helpers.js';
import { llmOptions } from '../llm-options.js';
import { CategoriesSection, CategoryRow } from '../views/components/categories-section.js';
import { SettingRow, type SettingView } from '../views/components/setting-row.js';
import { AdminPage } from '../views/pages/admin-page.js';

export function adminRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  app.get('/admin', async (c) => {
    const [prompts, categories, settings, llmProviders] = await Promise.all([
      deps.prompts.list(null),
      deps.categories.list(),
      Promise.all(SETTINGS.map((setting) => settingView(deps.settings, setting.key))),
      llmOptions(deps.llms),
    ]);
    return renderPage(
      c,
      <AdminPage
        prompts={prompts}
        categories={categories}
        settings={settings}
        llmProviders={llmProviders}
      />,
    );
  });

  const categories = async (c: Context) =>
    c.html(<CategoriesSection categories={await deps.categories.list()} />);

  app.post('/admin/categories', async (c) => {
    const { name, description } = await categoryFields(c);
    await deps.categories.create(name, description);
    return categories(c);
  });

  app.post('/admin/categories/:id', async (c) => {
    const id = intParam(c, 'id');
    const { name, description } = await categoryFields(c);
    await deps.categories.update(id, name, description);
    return c.html(<CategoryRow category={{ id, name, description }} />);
  });

  app.delete('/admin/categories/:id', async (c) => {
    await deps.categories.delete(intParam(c, 'id'));
    return categories(c);
  });

  app.post('/admin/settings/:key', async (c) => {
    const key = settingKey(c);
    const { value = '' } = await formFields(c);
    if (!value) throw new UserError('Value is empty');
    const { secret, options } = settingDefinition(key)!;
    const isUrl = !secret && !options;
    if (options && !options.some((option) => option.id === value))
      throw new UserError(`"${value}" is not one of the choices`);
    if (isUrl && !/^https?:\/\/\S+$/.test(value)) throw new UserError('Enter an http(s) URL');
    await deps.settings.set(key, isUrl ? value.replace(/\/+$/, '') : value);
    deps.llms.forgetModels();
    return c.html(<SettingRow setting={await settingView(deps.settings, key)} />);
  });

  app.delete('/admin/settings/:key', async (c) => {
    const key = settingKey(c);
    await deps.settings.clear(key);
    deps.llms.forgetModels();
    return c.html(<SettingRow setting={await settingView(deps.settings, key)} />);
  });

  return app;
}

async function categoryFields(c: Context) {
  const { name = '', description = '' } = await formFields(c);
  if (!name) throw new UserError('Category name is empty');
  if (name.includes(',')) throw new UserError('Category names cannot contain commas');
  return { name, description };
}

function settingKey(c: Context): SettingKey {
  const definition = settingDefinition(c.req.param('key') ?? '');
  if (!definition) throw new HTTPException(404);
  return definition.key as SettingKey;
}

async function settingView(settings: SettingsStore, key: SettingKey): Promise<SettingView> {
  const definition = settingDefinition(key)!;
  return {
    definition,
    stored: await settings.isStored(key),
    value: definition.secret ? null : await settings.get(key),
    defaultValue: settings.defaultFor(key),
  };
}
