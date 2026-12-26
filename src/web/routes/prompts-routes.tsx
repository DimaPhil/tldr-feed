import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { CONTENT_TYPES, type ContentType, isContentType } from '../../domain/content-type.js';
import { UserError } from '../../lib/errors.js';
import type { WebDeps } from '../deps.js';
import { formFields, found, intParam } from '../http-helpers.js';
import { llmOptions } from '../llm-options.js';
import { PromptRow } from '../views/components/prompt-row.js';

interface Scope {
  channelId: number | null;
  topicId?: number;
  allowed: readonly ContentType[];
  baseUrl: string;
}

const GLOBAL_SCOPE: Scope = { channelId: null, allowed: CONTENT_TYPES, baseUrl: '/admin/prompts' };

export function promptsRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  const channelScope = async (c: Context, topicId?: number): Promise<Scope> => {
    const channel = found(await deps.channels.get(intParam(c, 'id')));
    if (
      topicId !== undefined &&
      (channel.provider !== 'telegram' ||
        !Number.isInteger(topicId) ||
        topicId < 1 ||
        topicId > 2147483647 ||
        !(await deps.prompts.hasTopic(channel.id, topicId)))
    ) {
      throw new HTTPException(404);
    }
    return {
      channelId: channel.id,
      ...(topicId ? { topicId } : {}),
      allowed: deps.sources.get(channel.provider).contentTypes,
      baseUrl: `/channels/${channel.id}${topicId ? `/topics/${topicId}` : ''}/prompts`,
    };
  };

  const rows = async (c: Context, scope: Scope, type?: string) => {
    if (type !== undefined && !isContentType(type))
      throw new UserError(`Unknown content type "${type}"`);
    const [own, channel, globals, llmProviders] = await Promise.all([
      deps.prompts.list(scope.channelId, scope.topicId),
      scope.topicId ? deps.prompts.list(scope.channelId) : [],
      scope.channelId === null ? [] : deps.prompts.list(null),
      llmOptions(deps.llms),
    ]);
    return c.html(
      <>
        {(type ? [type] : scope.allowed).map((contentType) => (
          <PromptRow
            baseUrl={scope.baseUrl}
            contentType={contentType}
            topic={scope.topicId !== undefined}
            prompt={own.find((p) => p.contentType === contentType) ?? null}
            inherited={
              scope.channelId === null
                ? undefined
                : ([...channel, ...globals].find((p) => p.contentType === contentType) ?? null)
            }
            llmProviders={llmProviders}
          />
        ))}
      </>,
    );
  };

  const save = async (c: Context, scope: Scope) => {
    const type = c.req.param('type') ?? '';
    const { provider = '', model = '', prompt } = await formFields(c);
    if (prompt === undefined) throw new UserError('Prompt is missing');
    await deps.promptService.save(
      scope.channelId,
      type,
      scope.allowed,
      {
        provider,
        model,
        prompt,
      },
      scope.topicId,
    );
    return rows(c, scope, type);
  };

  const remove = async (c: Context, scope: Scope) => {
    const type = c.req.param('type') ?? '';
    await deps.promptService.remove(scope.channelId, type, scope.allowed, scope.topicId);
    return rows(c, scope, type);
  };

  app.post('/admin/prompts/:type', (c) => save(c, GLOBAL_SCOPE));
  app.delete('/admin/prompts/:type', (c) => remove(c, GLOBAL_SCOPE));
  app.post('/channels/:id/prompts/:type', async (c) => save(c, await channelScope(c)));
  app.delete('/channels/:id/prompts/:type', async (c) => remove(c, await channelScope(c)));

  app.get('/channels/:id/prompts', async (c) => {
    const topic = c.req.query('topicId');
    return rows(c, await channelScope(c, topic ? Number(topic) : undefined));
  });
  const topicPath = '/channels/:id/topics/:topicId/prompts/:type';
  app.post(topicPath, async (c) => save(c, await channelScope(c, intParam(c, 'topicId'))));
  app.delete(topicPath, async (c) => remove(c, await channelScope(c, intParam(c, 'topicId'))));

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
