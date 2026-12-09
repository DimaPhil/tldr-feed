import type { FrameStore } from '../article/frame-store.js';
import type { AnalysisQueue } from '../analysis/analysis-queue.js';
import type { PromptService } from '../analysis/prompt-service.js';
import type { ChannelService } from '../channels/channel-service.js';
import type { PostFeed } from '../channels/post-feed.js';
import type { CategoriesRepo } from '../db/categories-repo.js';
import type { ChannelsRepo } from '../db/channels-repo.js';
import type { PostsRepo } from '../db/posts-repo.js';
import type { PromptsRepo } from '../db/prompts-repo.js';
import type { SectionsRepo } from '../db/sections-repo.js';
import type { LlmRegistry } from '../llm/llm-registry.js';
import type { ChannelMonitor } from '../monitor/channel-monitor.js';
import type { SettingsStore } from '../settings/settings-store.js';
import type { SourceRegistry } from '../sources/source-registry.js';

export interface WebDeps {
  channels: ChannelsRepo;
  posts: PostsRepo;
  prompts: PromptsRepo;
  categories: CategoriesRepo;
  sections: SectionsRepo;
  frames: Pick<FrameStore, 'read'>;
  settings: SettingsStore;
  /** Configured origin for absolute links (`PUBLIC_URL`); null: derived from the request. */
  publicUrl: string | null;
  sources: SourceRegistry;
  llms: LlmRegistry;
  channelService: ChannelService;
  promptService: PromptService;
  feed: PostFeed;
  queue: Pick<AnalysisQueue, 'enqueue'> & Partial<Pick<AnalysisQueue, 'stats'>>;
  monitor: Pick<ChannelMonitor, 'check' | 'followChanged'> & Partial<Pick<ChannelMonitor, 'stats'>>;
}
