import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { UserError, errorMessage } from '../../lib/errors.js';
import { assertNever } from '../../lib/invariant.js';
import { SETTINGS, type SettingKey, settingDefinition } from '../../settings/definitions.js';
import type { SettingsStore } from '../../settings/settings-store.js';
import type { PublisherStats } from '../../showcase/showcase-publisher.js';
import type { WebDeps } from '../deps.js';
import { formFields, intParam, renderPage, toast } from '../http-helpers.js';
import { llmOptions } from '../llm-options.js';
import { CategoriesSection, CategoryRow } from '../views/components/categories-section.js';
import { SettingRow, type SettingView } from '../views/components/setting-row.js';
import { ShowcaseAdminStatus } from '../views/components/showcase-admin.js';
import { digestSettingsViews } from './digest-routes.js';
import { AdminPage } from '../views/pages/admin-page.js';

export function adminRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  /**
   * The showcase publisher's state. The switch is read here too: the publisher notices a change of
   * it a moment after the setting is saved, and this is asked for right then.
   */
  const showcaseStats = async (): Promise<PublisherStats> => {
    const stats = deps.showcases.stats();
    if ((await deps.settings.get('showcase_publishing')) !== 'paused') return stats;
    return { ...stats, paused: { reason: 'off', message: 'Publishing is paused', until: null } };
  };

  app.get('/admin', async (c) => {
    const [prompts, categories, settings, llmProviders, digests] = await Promise.all([
      deps.prompts.list(null),
      deps.categories.list(),
      Promise.all(SETTINGS.map((setting) => settingView(deps.settings, setting.key))),
      llmOptions(deps.llms),
      digestSettingsViews(deps),
    ]);
    return renderPage(
      c,
      <AdminPage
        prompts={prompts}
        categories={categories}
        settings={settings}
        digests={digests}
        llmProviders={llmProviders}
        showcase={await showcaseStats()}
      />,
    );
  });

  app.get('/admin/showcase', async (c) =>
    c.html(<ShowcaseAdminStatus stats={await showcaseStats()} />),
  );

  /** Asks the public app who it is; a failure is shown in place, not as an error page. */
  app.post('/admin/showcase/test', async (c) => {
    const test = await deps.showcases
      .testConnection()
      .catch((error: unknown) => ({ error: errorMessage(error) }));
    return c.html(<ShowcaseAdminStatus stats={await showcaseStats()} test={test} />);
  });

  /** Ends a pause the publisher took by itself (an outage, a refused key). */
  app.post('/admin/showcase/resume', async (c) => {
    deps.showcases.retryPublishing();
    return c.html(<ShowcaseAdminStatus stats={await showcaseStats()} />);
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

  /**
   * A setting's row after a change, with the rows of what the change cleared besides (a secret
   * entered for another address), which replace theirs wherever they are on the page.
   */
  const settingRows = async (c: Context, key: SettingKey, cleared: SettingKey[]) => {
    const [row, ...others] = await Promise.all(
      [key, ...cleared].map((one) => settingView(deps.settings, one)),
    );
    const [first] = others;
    if (first) toast(c, `${first.definition.label} cleared: enter it for the new address`);
    return c.html(
      <>
        <SettingRow setting={row!} />
        {others.map((setting) => (
          <SettingRow setting={setting} oob />
        ))}
      </>,
    );
  };

  app.post('/admin/settings/:key', async (c) => {
    const key = settingKey(c);
    const { value = '' } = await formFields(c);
    if (!value) throw new UserError('Value is empty');
    const definition = settingDefinition(key)!;
    let normalized = value;
    switch (definition.kind) {
      case 'select':
        if (!definition.options.some((option) => option.id === value))
          throw new UserError(`"${value}" is not one of the choices`);
        break;
      case 'url':
        if (!/^https?:\/\/\S+$/.test(value)) throw new UserError('Enter an http(s) URL');
        normalized = value.replace(/\/+$/, '');
        break;
      case 'secret':
        break;
      default:
        assertNever(definition);
    }
    const cleared = await deps.settings.set(key, normalized);
    deps.monitor.retryFailed();
    deps.llms.forgetModels();
    return settingRows(c, key, cleared);
  });

  app.delete('/admin/settings/:key', async (c) => {
    const key = settingKey(c);
    const cleared = await deps.settings.clear(key);
    deps.llms.forgetModels();
    return settingRows(c, key, cleared);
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
    value: definition.kind === 'secret' ? null : await settings.get(key),
    defaultValue: settings.defaultFor(key),
  };
}
