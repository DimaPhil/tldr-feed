import { vi } from 'vitest';
import type { PublishBadge } from '../../src/domain/showcase.js';
import type { PublisherStats } from '../../src/showcase/showcase-publisher.js';

export const idleStats: PublisherStats = {
  active: 0,
  published: 0,
  withdrawn: 0,
  held: 0,
  retried: 0,
  failed: 0,
  synced: 0,
  drafted: 0,
  paused: null,
};

/**
 * What the pages outside `/showcases` ask a `ShowcaseService`: no showcase takes anything unless
 * `badges` says so, by post id.
 */
export function fakeShowcases(badges: Record<number, PublishBadge[]> = {}) {
  return {
    badges: vi.fn(
      async (postIds: number[]) =>
        new Map(postIds.flatMap((id) => (badges[id] ? [[id, badges[id]] as const] : []))),
    ),
    ofChannel: vi.fn(async (_channelId: number) => [] as { id: number; slug: string }[]),
    channelImpact: vi.fn(async (_channelId: number) => ({ items: 0, showcases: 0 })),
    stats: vi.fn(() => idleStats),
  };
}
