import { type Context, Hono } from 'hono';
import { isFrameId } from '../../article/article.js';
import { postMarkdown } from '../../article/article-markdown.js';
import { transcriptMarkdown } from '../../article/transcript.js';
import { TranscriptPage } from '../views/pages/transcript-page.js';
import type { WebDeps } from '../deps.js';
import { HTTPException } from 'hono/http-exception';
import { feedQuery, TELEGRAM_KEYS } from '../feed-filter.js';
import {
  customPrompts,
  formFields,
  found,
  intParam,
  publishBadges,
  renderPage,
  requestOrigin,
  toast,
} from '../http-helpers.js';
import { AnalyzeDialog } from '../views/components/analyze-form.js';
import { ArticleSections } from '../views/components/article.js';
import { PostCard } from '../views/components/post-card.js';
import { ArticlePage } from '../views/pages/article-page.js';
import { PostPage, PostView, type PostViewProps } from '../views/pages/post-page.js';

/** An `Accept` header that asks for Markdown (and does not rule it out with `q=0`). */
const wantsMarkdown = (c: Context) =>
  /\btext\/markdown\b(?!\s*;\s*q=0(?:\.0*)?\s*(?:,|$))/i.test(c.req.header('accept') ?? '');

export function postsRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  /** A post's card; `channel=1` names its channel, as the feed lists cards of every channel. */
  const card = async (c: Context, id: number) => {
    const [preview, badges] = await Promise.all([
      deps.posts.preview(id),
      publishBadges(deps, [{ id }]),
    ]);
    const post = found(preview);
    const channel = c.req.query('channel') ? await deps.channels.get(post.channelId) : null;
    // A polled or re-analyzed card keeps the channel filters on its topic link.
    const current = post.topic && URL.parse(c.req.header('HX-Current-URL') ?? '');
    const channelFilters =
      current?.pathname === `/channels/${post.channelId}`
        ? feedQuery(Object.fromEntries(current.searchParams), TELEGRAM_KEYS).params
        : undefined;
    return c.html(
      <PostCard
        post={post}
        channel={channel ?? undefined}
        channelFilters={channelFilters}
        badges={badges.get(id)}
      />,
    );
  };

  const view = async (id: number): Promise<PostViewProps> => {
    const post = found(await deps.posts.get(id));
    const [channel, sections, neighbors, badges] = await Promise.all([
      deps.channels.get(post.channelId),
      deps.sections.list(),
      deps.posts.neighbors(post),
      publishBadges(deps, [post]),
    ]);
    return { post, channel: found(channel), sections, neighbors, badges: badges.get(id) };
  };

  /** What an analyze or stop answers: the post page's view when sent from it, else the card. */
  const updated = async (c: Context, id: number) =>
    c.req.header('HX-Target') === 'post-view'
      ? c.html(<PostView {...await view(id)} />)
      : card(c, id);

  app.get('/posts/:id', async (c) =>
    renderPage(c, <PostPage {...await view(intParam(c, 'id'))} />),
  );
  app.get('/posts/:id/view', async (c) => c.html(<PostView {...await view(intParam(c, 'id'))} />));
  app.get('/posts/:id/card', (c) => card(c, intParam(c, 'id')));

  /** The Markdown twin: the article, or any analysed post's summary, for agents. */
  const markdown = async (c: Context) => {
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const channel = found(await deps.channels.get(post.channelId));
    const text = found(postMarkdown(post, channel, requestOrigin(c, deps.publicUrl)));
    return c.body(text, 200, { 'Content-Type': 'text/markdown; charset=utf-8', Vary: 'Accept' });
  };

  app.get('/posts/:id/article.md', markdown);

  app.get('/posts/:id/article', async (c) => {
    if (wantsMarkdown(c)) return markdown(c);
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const article = found(post.article);
    const [channel, sections] = await Promise.all([
      deps.channels.get(post.channelId),
      deps.sections.list(),
    ]);
    c.header('Vary', 'Accept');
    return renderPage(
      c,
      <ArticlePage post={post} article={article} channel={found(channel)} sections={sections} />,
    );
  });

  /** The article's sections alone, for a brief that expands them in place. */
  app.get('/posts/:id/article/body', async (c) => {
    const post = found(await deps.posts.get(intParam(c, 'id')));
    return c.html(<ArticleSections post={post} article={found(post.article)} anchors={false} />);
  });

  const transcriptMd = async (c: Context) => {
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const transcript = found(await deps.posts.transcript(post));
    const channel = found(await deps.channels.get(post.channelId));
    const text = transcriptMarkdown(post, channel, transcript, requestOrigin(c, deps.publicUrl));
    return c.body(text, 200, { 'Content-Type': 'text/markdown; charset=utf-8', Vary: 'Accept' });
  };

  app.get('/posts/:id/transcript.md', transcriptMd);

  app.get('/posts/:id/transcript', async (c) => {
    if (wantsMarkdown(c)) return transcriptMd(c);
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const [transcript, channel, sections] = await Promise.all([
      deps.posts.transcript(post),
      deps.channels.get(post.channelId),
      deps.sections.list(),
    ]);
    c.header('Vary', 'Accept');
    return renderPage(
      c,
      <TranscriptPage
        post={post}
        channel={found(channel)}
        sections={sections}
        segments={found(transcript).segments}
      />,
    );
  });

  /** Stored images; the name is the content's hash, so it never changes. */
  for (const [route, extension, type, store] of [
    ['/frames/:file', '.webp', 'image/webp', deps.frames],
    ['/avatars/:file', '.jpg', 'image/jpeg', deps.avatarImages],
    ['/pictures/:file', '.jpg', 'image/jpeg', deps.pictures],
  ] as const)
    app.get(route, async (c) => {
      const file = c.req.param('file');
      const stem = file.endsWith(extension) ? file.slice(0, -extension.length) : '';
      const data = isFrameId(stem) ? await store.read(stem) : null;
      if (!data) throw new HTTPException(404);
      return c.body(data, 200, {
        'Content-Type': type,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
    });

  app.post('/posts/:id/stop', async (c) => {
    const id = intParam(c, 'id');
    await deps.queue.stopAnalysis({ postId: id });
    return updated(c, id);
  });

  /** The dialog a manual analysis starts from, with the prompts it would use. */
  app.get('/posts/:id/analyze', async (c) => {
    const post = found(await deps.posts.preview(intParam(c, 'id')));
    const channel = found(await deps.channels.get(post.channelId));
    const source = deps.sources.get(channel.provider);
    return c.html(
      <AnalyzeDialog
        post={post}
        {...await deps.promptService.forAnalysis(post, source, channel)}
        page={c.req.query('view') === 'page'}
        query={c.req.query('channel') ? '?channel=1' : ''}
      />,
    );
  });

  app.post('/posts/:id/analyze', async (c) => {
    const id = intParam(c, 'id');
    const prompts = customPrompts(await formFields(c));
    const queued = await deps.queue.enqueue(id, prompts);
    // Queued meanwhile (another tab, a sync): say that the typed prompts are not used.
    if (!queued && prompts) toast(c, 'Already being analyzed; your prompt was not used', true);
    return updated(c, id);
  });

  return app;
}
