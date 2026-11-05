import type { ChannelService } from '../channels/channel-service.js';
import type { ChannelsRepo } from '../db/channels-repo.js';
import type { Channel } from '../domain/models.js';
import { errorMessage } from '../lib/errors.js';

export interface Enqueuer {
  enqueue(postId: number): Promise<void>;
}

/** Periodically pulls new posts of auto-followed channels and queues them for analysis. */
export class ChannelMonitor {
  private timer: NodeJS.Timeout | null = null;
  private tick: Promise<void> = Promise.resolve();

  constructor(
    private readonly channels: ChannelsRepo,
    private readonly service: ChannelService,
    private readonly queue: Enqueuer,
    private readonly intervalMs: number,
  ) {}

  start(): void {
    const run = () => {
      this.tick = this.runOnce().finally(() => {
        if (this.timer) this.timer = setTimeout(run, this.intervalMs);
      });
    };
    this.timer = setTimeout(run, 0);
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.tick;
  }

  async runOnce(): Promise<void> {
    for (const channel of await this.channels.listFollowed()) {
      await this.check(channel).catch((error: unknown) =>
        console.warn(`monitor: ${channel.provider}/${channel.handle}: ${errorMessage(error)}`),
      );
    }
  }

  /** Syncs one channel; new posts are queued when the channel is auto-followed. */
  async check(channel: Channel): Promise<number> {
    const fresh = await this.service.syncLatest(channel);
    const since = channel.autoFollow ? channel.autoFollowSince : null;
    const eligible = since ? fresh.filter((post) => post.publishedAt >= since) : [];
    for (const post of eligible) await this.queue.enqueue(post.id);
    return fresh.length;
  }
}
