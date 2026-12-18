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
import { PostsRepo } from './db/posts-repo.js';
import { PromptsRepo } from './db/prompts-repo.js';
import { SectionsRepo } from './db/sections-repo.js';
import { AnthropicProvider } from './llm/anthropic-provider.js';
import { GeminiProvider } from './llm/gemini-provider.js';
import { LlmRegistry } from './llm/llm-registry.js';
import { OpenAiCompatibleProvider } from './llm/openai-compatible-provider.js';
import { MediaIngestClient } from './media-ingest/media-ingest-client.js';
import { DEFAULT_MEDIA_PROVIDER } from './media-ingest/media-providers.js';
import { ChannelMonitor } from './monitor/channel-monitor.js';
import type { SecretBox } from './settings/secret-box.js';
import { SettingsStore } from './settings/settings-store.js';
import { DiscordProvider } from './sources/discord/discord-provider.js';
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
}

/** Composition root: the only place that knows concrete implementations. */
export function createContainer(sql: Sql, box: SecretBox, config: Config): Container {
  const settings = new SettingsStore(sql, box, {
    media_ingest_url: config.MEDIA_INGEST_URL,
    telegram_proxy_url: config.TELEGRAM_PROXY_URL,
    openai_base_url: 'https://api.openai.com/v1',
    media_provider: DEFAULT_MEDIA_PROVIDER,
  });

  const dbRefreshMs = config.MONITOR_DB_REFRESH_SECONDS * 1000;
  const channels = new ChannelsRepo(sql, { followedTtlMs: dbRefreshMs });
  const posts = new PostsRepo(sql);
  const prompts = new PromptsRepo(sql);
  const categories = new CategoriesRepo(sql);
  const sections = new SectionsRepo(sql);
  const frames = new FrameStore(config.FRAMES_DIR);

  const sources = new SourceRegistry([
    new TelegramProvider(settings),
    new YouTubeProvider(settings),
    new DiscordProvider(settings),
    new XProvider(),
    new WebProvider(),
  ]);
  const llms = new LlmRegistry([
    new OpenAiCompatibleProvider(settings, {
      id: 'openai',
      label: 'OpenAI',
      keySetting: 'openai_api_key',
      baseUrl: { setting: 'openai_base_url' },
    }),
    new AnthropicProvider(settings),
    new GeminiProvider(settings),
    new OpenAiCompatibleProvider(settings, {
      id: 'openrouter',
      label: 'OpenRouter',
      keySetting: 'openrouter_api_key',
      baseUrl: 'https://openrouter.ai/api/v1',
    }),
  ]);

  const mediaIngest = new MediaIngestClient(settings);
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
  const avatars = new AvatarService(sources, channels);
  const channelService = new ChannelService(sources, channels, posts, avatars);
  const monitor = new ChannelMonitor(channels, sources, channelService, queue, {
    intervalMs: config.POLL_INTERVAL_SECONDS * 1000,
    dbRefreshMs,
  });

  return {
    channels,
    posts,
    prompts,
    categories,
    sections,
    frames,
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
