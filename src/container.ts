import path from 'node:path';
import { FrameStore } from './article/frame-store.js';
import { AnalysisQueue } from './analysis/analysis-queue.js';
import { MediaAnalyzer } from './analysis/media-analyzer.js';
import { PostAnalyzer } from './analysis/post-analyzer.js';
import { PromptService } from './analysis/prompt-service.js';
import { TextAnalyzer } from './analysis/text-analyzer.js';
import { AvatarService } from './channels/avatar-service.js';
import { ChannelService } from './channels/channel-service.js';
import { PostFeed } from './channels/post-feed.js';
import type { Config } from './config.js';
import { CategoriesRepo } from './db/categories-repo.js';
import { ChannelsRepo } from './db/channels-repo.js';
import type { Sql } from './db/client.js';
import { DigestsRepo } from './db/digests-repo.js';
import { PostsRepo } from './db/posts-repo.js';
import { PromptsRepo } from './db/prompts-repo.js';
import { SectionsRepo } from './db/sections-repo.js';
import { DigestImages } from './digest/digest-images.js';
import { DigestScheduler } from './digest/digest-scheduler.js';
import { DigestWriter } from './digest/digest-writer.js';
import { LlmRegistry } from './llm/llm-registry.js';
import { AgentProvider } from './llm/agent-provider.js';
import { MediaIngestClient } from './media-ingest/media-ingest-client.js';
import { DEFAULT_MEDIA_PROVIDER, DEFAULT_TRANSCRIPTION } from './media-ingest/media-providers.js';
import { ChannelMonitor } from './monitor/channel-monitor.js';
import type { SecretBox } from './settings/secret-box.js';
import { SettingsStore } from './settings/settings-store.js';
import { DiscordProvider } from './sources/discord/discord-provider.js';
import { InstagramProvider } from './sources/instagram/instagram-provider.js';
import { SourceRegistry } from './sources/source-registry.js';
import { TelegramProvider } from './sources/telegram/telegram-provider.js';
import { WebProvider } from './sources/web/web-provider.js';
import { XProvider } from './sources/x/x-provider.js';
import { YouTubeProvider } from './sources/youtube/youtube-provider.js';
import type { WebDeps } from './web/deps.js';

export interface Container extends WebDeps {
  avatars: AvatarService;
  queue: AnalysisQueue;
  monitor: ChannelMonitor;
  digestScheduler: DigestScheduler;
}

/** Composition root: the only place that knows concrete implementations. */
export function createContainer(sql: Sql, box: SecretBox, config: Config): Container {
  const settings = new SettingsStore(sql, box, {
    media_ingest_url: config.MEDIA_INGEST_URL,
    telegram_proxy_url: config.TELEGRAM_PROXY_URL,
    media_provider: DEFAULT_MEDIA_PROVIDER,
    transcription: DEFAULT_TRANSCRIPTION,
    writer_fallback: 'off',
    transcription_fallback: 'off',
  });

  const dbRefreshMs = config.MONITOR_DB_REFRESH_SECONDS * 1000;
  const channels = new ChannelsRepo(sql, { followedTtlMs: dbRefreshMs });
  const posts = new PostsRepo(sql);
  const prompts = new PromptsRepo(sql);
  const categories = new CategoriesRepo(sql);
  const sections = new SectionsRepo(sql);
  const digests = new DigestsRepo(sql);
  const frames = new FrameStore(config.FRAMES_DIR);
  const avatarImages = new FrameStore(path.join(config.FRAMES_DIR, 'avatars'), 'jpg');
  const pictures = new FrameStore(path.join(config.FRAMES_DIR, 'pictures'), 'jpg');

  const sources = new SourceRegistry([
    new TelegramProvider(settings),
    new YouTubeProvider(settings),
    new DiscordProvider(settings),
    new XProvider(),
    new InstagramProvider(),
    new WebProvider(),
  ]);
  const mediaIngest = new MediaIngestClient(settings);
  const llms = new LlmRegistry([
    new AgentProvider(settings, mediaIngest, 'claude-code', 'Claude Code'),
    new AgentProvider(settings, mediaIngest, 'codex', 'Codex'),
  ]);
  const analyzer = new PostAnalyzer({
    channels,
    posts,
    prompts,
    categories,
    sections,
    sources,
    media: new MediaAnalyzer(mediaIngest, {
      pollMs: config.MEDIA_JOB_POLL_MS,
      timeoutMs: config.MEDIA_JOB_TIMEOUT_MS,
    }),
    text: new TextAnalyzer(llms),
    frames,
    settings,
  });
  const queue = new AnalysisQueue(posts, analyzer, {
    concurrency: config.ANALYSIS_CONCURRENCY,
    idleMs: config.ANALYSIS_IDLE_POLL_SECONDS * 1000,
    cancelJob: (jobId) => mediaIngest.cancel(jobId),
  });
  const avatars = new AvatarService(sources, channels, avatarImages);
  const channelService = new ChannelService(sources, channels, posts, avatars);
  const monitor = new ChannelMonitor(channels, sources, channelService, queue, {
    intervalMs: config.POLL_INTERVAL_SECONDS * 1000,
    dbRefreshMs,
  });
  const digestWriter = new DigestWriter(digests, llms, new DigestImages(sources, pictures));
  const digestScheduler = new DigestScheduler(digests, digestWriter, llms);

  return {
    channels,
    posts,
    prompts,
    categories,
    sections,
    digests,
    digestScheduler,
    frames,
    avatarImages,
    pictures,
    settings,
    publicUrl: config.PUBLIC_URL ?? null,
    sources,
    llms,
    channelService,
    promptService: new PromptService(prompts, llms),
    feed: new PostFeed(posts, channels, channelService),
    queue,
    mediaJobs: mediaIngest,
    monitor,
    avatars,
  };
}
