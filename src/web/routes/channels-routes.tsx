import { ChannelActivityRefresh } from '../views/components/channel-activity.js';
import { type Context, Hono } from 'hono';
import { FOLLOW_MODES, type Channel } from '../../domain/models.js';
import { COLLECTION_SOURCE, isUnsorted } from '../../lib/collections.js';
import { UserError, errorMessage } from '../../lib/errors.js';
import { errorFields, logEvent } from '../../lib/log.js';
import { WaitError } from '../../lib/request-gate.js';
import type { WebDeps } from '../deps.js';
import { CHANNEL_KEYS, TELEGRAM_KEYS, feedQuery, withParams } from '../feed-filter.js';
import {
  customPrompts,
  formFields,
  found,
  intParam,
  publishBadges,
  renderPage,
  toast,
} from '../http-helpers.js';
import type { CustomPrompts } from '../../domain/models.js';
import { PromptFields, type PromptFieldsProps } from '../views/components/analyze-form.js';
import { llmOptions } from '../llm-options.js';
import { findToggle } from '../../sources/channel-options.js';
import {
  isMediaProvider,
  isTranscription,
  resolveMediaProvider,
  resolveTranscription,
  resolveWriterFallback,
  resolveTranscriptionFallback,
  WRITER_FALLBACKS,
  TRANSCRIPTION_FALLBACKS,
} from '../../media-ingest/media-providers.js';
import {
  type GlobalMedia,
  MediaProviderRow,
  hasSpeech,
} from '../views/components/media-provider-row.js';
import { ChannelOptionsMenu } from '../views/components/channel-options-menu.js';
import { ChannelPreview, LinkPreview, PreviewError } from '../views/components/channel-preview.js';
import type { LinkTarget, SavedLink } from '../../channels/channel-service.js';
import { CheckStatus } from '../views/components/check-status.js';
import { FollowSelect } from '../views/components/follow-select.js';
import { ChannelPosts } from '../views/components/post-list.js';
import { EditLinkDialog } from '../views/components/link-forms.js';
import { PostCard } from '../views/components/post-card.js';
import { ChannelPage, TopicPicker } from '../views/pages/channel-page.js';
import { ChannelsPage } from '../views/pages/channels-page.js';

const channelKeys = (channel: Channel) =>
  channel.provider === 'telegram' ? TELEGRAM_KEYS : CHANNEL_KEYS;

export function channelsRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  /** The global media settings a channel follows unless it chooses its own. */
  const globalMedia = async (): Promise<GlobalMedia> => {
    const [provider, transcription, writerFallback, transcriptionFallback] = await Promise.all([
      deps.settings.get('media_provider'),
      deps.settings.get('transcription'),
      deps.settings.get('writer_fallback'),
      deps.settings.get('transcription_fallback'),
    ]);
    return {
      provider: resolveMediaProvider(null, provider),
      transcription: resolveTranscription(null, transcription),
      writerFallback: resolveWriterFallback(null, writerFallback) ?? 'off',
      transcriptionFallback: resolveTranscriptionFallback(null, transcriptionFallback) ?? 'off',
    };
  };

  app.get('/channels', async (c) => {
    const [channels, sections] = await Promise.all([
      deps.channels.listWithStats(),
      deps.sections.list(),
    ]);
    return renderPage(
      c,
      <ChannelsPage channels={channels} sections={sections} sources={deps.sources.list()} />,
    );
  });

  app.get('/channels/preview', async (c) => {
    const { provider = '', input = '' } = c.req.query();
    if (!input.trim()) return c.html('');
    try {
      if (provider === COLLECTION_SOURCE) {
        const [preview, prompts] = await Promise.all([
          deps.channelService.previewLink(input),
          linkPrompts(input, 'unsorted'),
        ]);
        return c.html(<LinkPreview {...preview} prompts={prompts} />);
      }
      return c.html(
        <ChannelPreview preview={await deps.channelService.preview(provider, input)} />,
      );
    } catch (error) {
      return c.html(<PreviewError message={errorMessage(error)} />);
    }
  });

  /**
   * Saves a link and analyzes it right away; a link the collection already holds keeps its
   * analysis. A refused link is a 422, shown as a toast, and leaves the form as it is.
   */
  const saveLink = async (
    input: string,
    target: LinkTarget,
    title: string,
    prompts: CustomPrompts | null,
  ): Promise<SavedLink> => {
    const saved = await deps.channelService.saveLink(input, target, title);
    if (saved.added) await deps.queue.enqueue(saved.postId, prompts);
    return saved;
  };

  /** The configured prompts a link would be analyzed with in the target collection. */
  const linkPrompts = async (input: string, target: LinkTarget): Promise<PromptFieldsProps> => {
    const { post, collection } = await deps.channelService.readLink(input, target);
    const source = deps.sources.get(COLLECTION_SOURCE);
    return deps.promptService.forAnalysis({ ...post, topic: null }, source, collection);
  };

  /** The prompt fields of a link form again, after its link or collection changed. */
  app.post('/links/prompts', async (c) => {
    const fields = await formFields(c);
    try {
      const prompts = await linkPrompts(fields.input ?? '', await linkTarget(fields));
      return c.html(<PromptFields {...prompts} custom={customPrompts(fields)} />);
    } catch (error) {
      // Not a link (yet): saving says what is wrong with it.
      if (error instanceof UserError) return c.html('');
      throw error;
    }
  });

  /** The collection fields of a link form: `collection` ('' Unsorted, an id, or 'new'). */
  const linkTarget = async (fields: Record<string, string>): Promise<LinkTarget> => {
    const { collection = '', name = '', sectionId = '' } = fields;
    if (collection === 'new') {
      const section = sectionId ? found(await deps.sections.get(Number(sectionId) || 0)) : null;
      return { newCollection: name, sectionId: section?.id ?? null };
    }
    return collection ? { collectionId: Number(collection) || 0 } : 'unsorted';
  };

  app.post('/channels', async (c) => {
    const fields = await formFields(c);
    const { provider = '', input = '', sectionId = '', title = '' } = fields;
    if (provider === COLLECTION_SOURCE) {
      const { collection: saved, postId } = await saveLink(
        input,
        await linkTarget(fields),
        title,
        customPrompts(fields),
      );
      c.header('HX-Redirect', `/channels/${saved.id}#post-${postId}`);
      return c.body(null, 204);
    }
    const section = sectionId ? found(await deps.sections.get(Number(sectionId) || 0)) : null;
    try {
      const channel = await deps.channelService.add(provider, input, section?.id ?? null);
      c.header('HX-Redirect', `/channels/${channel.id}`);
      return c.body(null, 204);
    } catch (error) {
      return c.html(<PreviewError message={errorMessage(error)} />);
    }
  });

  /** Every channel row's activity badge, out of band (see `ChannelActivityPoller`);
   * before `/channels/:id`, which would take it. */
  app.get('/channels/activity', async (c) =>
    c.html(<ChannelActivityRefresh channels={await deps.channels.activityAll()} />),
  );

  /** A page of a channel's posts with their Publish badges (one query for the page). */
  const feedPage = async (...args: Parameters<WebDeps['feed']['page']>) => {
    const page = await deps.feed.page(...args);
    return { page, badges: await publishBadges(deps, page.posts) };
  };

  app.get('/channels/:id', async (c) => {
    const channel = found(await deps.channels.get(intParam(c, 'id')));
    const { params, filter } = feedQuery(c.req.query(), channelKeys(channel));
    const filtered = Object.keys(params).length > 0;
    const telegram = channel.provider === 'telegram';
    // A short initial page can import older posts, changing the counts.
    const stableCounts = channel.historyExhausted || filtered;
    const [
      { page, badges },
      categories,
      sections,
      prompts,
      globalPrompts,
      llmProviders,
      media,
      sites,
      topics,
      showcases,
      withdraws,
    ] = await Promise.all([
      feedPage(channel, null, filter),
      deps.categories.list(),
      deps.sections.list(),
      deps.prompts.list(channel.id),
      deps.prompts.list(null),
      llmOptions(deps.llms),
      globalMedia(),
      isUnsorted(channel) && !filtered ? deps.posts.sites(channel.id) : null,
      telegram && stableCounts ? deps.posts.topics(channel.id) : null,
      deps.showcases.ofChannel(channel.id),
      deps.showcases.channelImpact(channel.id),
    ]);
    return renderPage(
      c,
      <ChannelPage
        channel={channel}
        source={deps.sources.get(channel.provider)}
        page={page}
        categories={categories}
        sections={sections}
        prompts={prompts}
        globalPrompts={globalPrompts}
        llmProviders={llmProviders}
        globalMedia={media}
        topics={topics ?? (telegram ? await deps.posts.topics(channel.id) : [])}
        sites={sites}
        params={params}
        showcases={showcases}
        withdraws={withdraws}
        badges={badges}
      />,
    );
  });

  app.get('/channels/:id/posts', async (c) => {
    const channel = found(await deps.channels.get(intParam(c, 'id')));
    const query = c.req.query();
    const { params } = feedQuery(query, channelKeys(channel));
    // A filter change (not "load more") keeps the address in step, for reloads and bookmarks.
    if (c.req.header('HX-Trigger') === 'filters')
      c.header('HX-Replace-Url', withParams(`/channels/${channel.id}`, params));
    return postList(c, channel, params, query.cursor ?? null);
  });

  /** From the collection's own page: its first page again, with the new link on top. */
  app.post('/channels/:id/links', async (c) => {
    const fields = await formFields(c);
    const { input = '', title = '' } = fields;
    const target = { collectionId: intParam(c, 'id') };
    const saved = await saveLink(input, target, title, customPrompts(fields));
    if (!saved.added) toast(c, 'Already in this collection');
    return postList(c, saved.collection, {}, null);
  });

  app.get('/posts/:id/link', async (c) => {
    const post = found(await deps.posts.preview(intParam(c, 'id')));
    const [collections, sections] = await Promise.all([
      deps.channelService.collections(),
      deps.sections.list(),
    ]);
    return c.html(<EditLinkDialog post={post} collections={collections} sections={sections} />);
  });

  /**
   * Renames and moves a saved link. Its card is updated in place, or removed when the link
   * left the collection whose page it is shown on.
   */
  app.post('/posts/:id/link', async (c) => {
    const id = intParam(c, 'id');
    const fields = await formFields(c);
    const { collection, moved } = await deps.channelService.editLink(
      id,
      fields.title ?? '',
      await linkTarget(fields),
    );
    c.header('HX-Retarget', `#post-${id}`);
    const page = new URL(c.req.header('HX-Current-URL') ?? '/', 'http://local').pathname;
    if (moved) toast(c, `Moved to ${collection.title}`);
    if (moved && page.startsWith('/channels/') && page !== `/channels/${collection.id}`) {
      c.header('HX-Reswap', 'delete');
      return c.body(null, 200);
    }
    c.header('HX-Reswap', 'outerHTML');
    const [post, badges] = await Promise.all([
      deps.posts.preview(id),
      publishBadges(deps, [{ id }]),
    ]);
    return c.html(<PostCard post={found(post)} badges={badges.get(id)} />);
  });

  app.post('/channels/:id/rename', async (c) => {
    const { name = '' } = await formFields(c);
    const collection = await deps.channelService.renameCollection(intParam(c, 'id'), name);
    c.header('HX-Redirect', `/channels/${collection.id}`);
    return c.body(null, 204);
  });

  /** A collection is saved to by hand: it has no source to follow or check. */
  const synced = async (id: number): Promise<Channel> => {
    const channel = found(await deps.channels.get(id));
    if (deps.sources.get(channel.provider).postFromLink)
      throw new UserError('A collection has no source to follow or check');
    return channel;
  };

  app.post('/channels/:id/follow', async (c) => {
    const fields = await formFields(c);
    const mode = FOLLOW_MODES.find((name) => name === fields.mode);
    if (!mode) throw new UserError('Unknown update mode');
    const id = (await synced(intParam(c, 'id'))).id;
    const channel = found(await deps.channels.setFollowMode(id, mode));
    // Joining and restarting pushes runs in the background; failures only log.
    void deps.monitor
      .followChanged(channel)
      .catch((error: unknown) =>
        logEvent('warn', 'channel.follow_failed', { channelId: channel.id, ...errorFields(error) }),
      );
    return c.html(<FollowSelect channel={channel} />);
  });

  app.post('/channels/:id/options', async (c) => {
    const id = intParam(c, 'id');
    const { key = '', enabled } = await formFields(c);
    const { toggles = [] } = deps.sources.get(found(await deps.channels.get(id)).provider);
    const toggle = findToggle(toggles, key);
    // Takes effect from the next sync; posts already stored stay as they are.
    const channel = found(await deps.channels.setOption(id, toggle.key, enabled === 'true'));
    return c.html(<ChannelOptionsMenu channel={channel} toggles={toggles} />);
  });

  app.post('/channels/:id/media-provider', async (c) => {
    const { provider = '' } = await formFields(c);
    if (provider && !isMediaProvider(provider))
      throw new UserError(`"${provider}" is not a Media Ingest provider`);
    // Applies to analyses started from now on; finished ones stay as they are.
    const channel = found(
      await deps.channels.setMediaProvider(intParam(c, 'id'), provider || null),
    );
    return mediaSettings(c, channel);
  });

  app.post('/channels/:id/transcription', async (c) => {
    const { transcription = '' } = await formFields(c);
    // Empty follows the global setting.
    const own = transcription || null;
    if (own !== null && !isTranscription(own))
      throw new UserError(`"${own}" is not a transcription option`);
    // Like the provider: analyses started from now on use it.
    const channel = found(await deps.channels.setTranscription(intParam(c, 'id'), own));
    return mediaSettings(c, channel);
  });

  app.post('/channels/:id/writer-fallback', async (c) => {
    const { writerFallback } = await formFields(c);
    const own =
      writerFallback === ''
        ? null
        : WRITER_FALLBACKS.find((option) => option.id === writerFallback)?.id;
    if (own === undefined) throw new UserError('Invalid writer fallback');
    const channel = found(await deps.channels.setWriterFallback(intParam(c, 'id'), own));
    return mediaSettings(c, channel);
  });

  app.post('/channels/:id/transcription-fallback', async (c) => {
    const { transcriptionFallback } = await formFields(c);
    const own =
      transcriptionFallback === ''
        ? null
        : TRANSCRIPTION_FALLBACKS.find((option) => option.id === transcriptionFallback)?.id;
    if (own === undefined) throw new UserError('Invalid transcription fallback');
    const channel = found(await deps.channels.setTranscriptionFallback(intParam(c, 'id'), own));
    return mediaSettings(c, channel);
  });

  const mediaSettings = async (c: Context, channel: Channel) =>
    c.html(
      <MediaProviderRow
        channel={channel}
        global={await globalMedia()}
        speech={hasSpeech(deps.sources.get(channel.provider).contentTypes)}
      />,
    );

  /** Syncs now and re-renders the (filtered) feed and the status dot, also when the sync fails. */
  app.post('/channels/:id/sync', async (c) => {
    const id = intParam(c, 'id');
    const before = await synced(id);
    const { params } = feedQuery(await formFields(c), channelKeys(before));
    let failed = false;
    try {
      const added = await deps.monitor.check(before);
      toast(c, added === 0 ? 'No new posts' : `${added} new post${added === 1 ? '' : 's'}`);
    } catch (error) {
      failed = true;
      const reason = error instanceof WaitError ? error.detail : errorMessage(error);
      toast(c, `Check failed: ${reason}`, true);
    }
    const channel = (await deps.channels.get(id)) ?? before;
    return postList(c, channel, params, null, { withStatus: true, storedOnly: failed });
  });

  const postList = async (
    c: Context,
    channel: Channel,
    params: Record<string, string>,
    cursor: string | null,
    { withStatus = false, storedOnly = false } = {},
  ) => {
    const { filter } = feedQuery(params, channelKeys(channel));
    const { page, badges } = await feedPage(channel, cursor, filter, { storedOnly });
    // Unsorted unfiltered from the top: grouped by site again.
    const grouped = isUnsorted(channel) && cursor === null && Object.keys(params).length === 0;
    const sites = grouped ? await deps.posts.sites(channel.id) : null;
    return c.html(
      <>
        <ChannelPosts
          channelId={channel.id}
          page={page}
          filter={params}
          sites={sites}
          badges={badges}
        />
        {channel.provider === 'telegram' &&
        (withStatus ||
          cursor !== null ||
          (!channel.historyExhausted && Object.keys(params).length === 0)) ? (
          <TopicPicker topics={await deps.posts.topics(channel.id)} selected={params.topic} oob />
        ) : null}
        {withStatus ? <CheckStatus channel={channel} id="check-status" oob /> : null}
      </>,
    );
  };

  app.delete('/channels/:id', async (c) => {
    await deps.channels.delete(intParam(c, 'id'));
    c.header('HX-Redirect', '/channels');
    return c.body(null, 204);
  });

  return app;
}
