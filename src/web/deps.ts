import type { FrameStore } from '../article/frame-store.js';
import type { AnalysisQueue } from '../analysis/analysis-queue.js';
import type { PromptService } from '../analysis/prompt-service.js';
import type { ChannelService } from '../channels/channel-service.js';
import type { PostFeed } from '../channels/post-feed.js';
import type { CategoriesRepo } from '../db/categories-repo.js';
import type { ChannelsRepo } from '../db/channels-repo.js';
import type { DigestsRepo } from '../db/digests-repo.js';
import type { PostsRepo } from '../db/posts-repo.js';
import type { PromptsRepo } from '../db/prompts-repo.js';
import type { SectionsRepo } from '../db/sections-repo.js';
import type { DigestScheduler } from '../digest/digest-scheduler.js';
import type { LlmRegistry } from '../llm/llm-registry.js';
import type { MediaIngestClient } from '../media-ingest/media-ingest-client.js';
import type { ChannelMonitor } from '../monitor/channel-monitor.js';
import type { SettingsStore } from '../settings/settings-store.js';
import type { ShowcasePublisher } from '../showcase/showcase-publisher.js';
import type { ShowcaseService } from '../showcase/showcase-service.js';
import type { SourceRegistry } from '../sources/source-registry.js';

export interface WebDeps {
  channels: ChannelsRepo;
  posts: PostsRepo;
  prompts: PromptsRepo;
  categories: CategoriesRepo;
  sections: SectionsRepo;
  digests: DigestsRepo;
  digestScheduler: Pick<DigestScheduler, 'configure' | 'create' | 'rewrite'>;
  frames: Pick<FrameStore, 'read'>;
  /** Channel pictures the app keeps a copy of. */
  avatarImages: Pick<FrameStore, 'read'>;
  /** Pictures of posts that digests show. */
  pictures: Pick<FrameStore, 'read'>;
  settings: SettingsStore;
  /** Configured origin for absolute links (`PUBLIC_URL`); null: derived from the request. */
  publicUrl: string | null;
  sources: SourceRegistry;
  llms: LlmRegistry;
  channelService: ChannelService;
  promptService: PromptService;
  feed: PostFeed;
  queue: Pick<AnalysisQueue, 'enqueue' | 'stopAnalysis' | 'retryFailed'> &
    Partial<Pick<AnalysisQueue, 'stats'>>;
  /** Live stage of running Media Ingest jobs for the jobs dashboard. */
  mediaJobs?: Pick<MediaIngestClient, 'get'>;
  monitor: Pick<ChannelMonitor, 'check' | 'followChanged' | 'retryFailed'> &
    Partial<Pick<ChannelMonitor, 'stats'>>;
  /** Everything the showcase pages do (see `ShowcaseService`). */
  showcases: ShowcaseService;
  /** For `/healthz`: counters kept in memory. */
  showcasePublisher?: Pick<ShowcasePublisher, 'stats'>;
}
