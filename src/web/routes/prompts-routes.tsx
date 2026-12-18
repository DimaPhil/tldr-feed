import { type Context, Hono } from 'hono';
import { CONTENT_TYPES, type ContentType, isContentType } from '../../domain/content-type.js';
import { UserError } from '../../lib/errors.js';
import type { WebDeps } from '../deps.js';
import { formFields, found, intParam } from '../http-helpers.js';
import { llmOptions } from '../llm-options.js';
import { PromptRow } from '../views/components/prompt-row.js';

interface Scope {
  channelId: number | null;
  allowed: readonly ContentType[];
  baseUrl: string;
}

const GLOBAL_SCOPE: Scope = { channelId: null, allowed: CONTENT_TYPES, baseUrl: '/admin/prompts' };

export function promptsRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  const channelScope = async (c: Context): Promise<Scope> => {
    const channel = found(await deps.channels.get(intParam(c, 'id')));
    return {
      channelId: channel.id,
      allowed: deps.sources.get(channel.provider).contentTypes,
      baseUrl: `/channels/${channel.id}/prompts`,
    };
  };

  const row = async (c: Context, scope: Scope, type: string) => {
    if (!isContentType(type)) throw new UserError(`Unknown content type "${type}"`);
    const [own, globals, llmProviders] = await Promise.all([
      deps.prompts.list(scope.channelId),
      scope.channelId === null ? Promise.resolve([]) : deps.prompts.list(null),
      llmOptions(deps.llms),
    ]);
    const byType = (list: typeof own) => list.find((p) => p.contentType === type) ?? null;
    return c.html(
      <PromptRow
        baseUrl={scope.baseUrl}
        contentType={type}
        prompt={byType(own)}
        inherited={scope.channelId === null ? undefined : byType(globals)}
        llmProviders={llmProviders}
      />,
    );
  };

  const save = async (c: Context, scope: Scope) => {
    const type = c.req.param('type') ?? '';
    const { provider = '', model = '', prompt = '' } = await formFields(c);
    await deps.promptService.save(scope.channelId, type, scope.allowed, {
      provider,
      model,
      prompt,
    });
    return row(c, scope, type);
  };

  const remove = async (c: Context, scope: Scope) => {
    const type = c.req.param('type') ?? '';
    await deps.promptService.remove(scope.channelId, type, scope.allowed);
    return row(c, scope, type);
  };

  app.post('/admin/prompts/:type', (c) => save(c, GLOBAL_SCOPE));
  app.delete('/admin/prompts/:type', (c) => remove(c, GLOBAL_SCOPE));
  app.post('/channels/:id/prompts/:type', async (c) => save(c, await channelScope(c)));
  app.delete('/channels/:id/prompts/:type', async (c) => remove(c, await channelScope(c)));

  app.get('/llm/models', async (c) => {
    const models = await deps.llms.models(c.req.query('provider') ?? '');
    return c.html(
      <>
        {models.map((model) => (
          <option value={model.id}>{model.name === model.id ? '' : model.name}</option>
        ))}
      </>,
    );
  });

  return app;
}
