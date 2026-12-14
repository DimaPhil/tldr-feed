import { expect, it, vi } from 'vitest';
import { AvatarService } from '../../src/channels/avatar-service.js';
import type { ChannelsRepo } from '../../src/db/channels-repo.js';
import type { Channel } from '../../src/domain/models.js';
import type { SourceProvider } from '../../src/sources/source-provider.js';
import { SourceRegistry } from '../../src/sources/source-registry.js';

const channel = { id: 1, provider: 'x' } as Channel;

function setup() {
  const avatarUrl = vi.fn();
  const sources = new SourceRegistry([
    { id: 'x', avatarUrl } as unknown as SourceProvider,
    { id: 'telegram' } as SourceProvider,
  ]);
  const listWithoutAvatar = vi.fn(async () => [channel, { ...channel, id: 2 }]);
  const saveAvatars = vi.fn();
  const repo = { listWithoutAvatar, saveAvatars } as unknown as ChannelsRepo;
  return { service: new AvatarService(sources, repo), avatarUrl, listWithoutAvatar, saveAvatars };
}

it('accepts public CDN pictures without requesting the profile again', async () => {
  const { service, avatarUrl, saveAvatars } = setup();
  const url = 'https://pbs.twimg.com/profile_images/123/photo.jpg';
  await service.refresh(channel, url);
  expect(avatarUrl).not.toHaveBeenCalled();
  expect(saveAvatars).toHaveBeenCalledWith([{ id: 1, url }]);
});

it.each([
  'https://proxy.internal/chats/1/photo',
  'https://pbs.twimg.com.evil.test/photo',
  'https://user:password@pbs.twimg.com/photo',
  'https://cdn.discordapp.com/photo?token=private',
  'http://pbs.twimg.com/photo',
])('ignores non-public avatar %s', async (url) => {
  const { service, saveAvatars } = setup();
  await service.refresh(channel, url);
  expect(saveAvatars).not.toHaveBeenCalled();
});

it('backfills only providers with public pictures and skips unavailable images', async () => {
  const { service, avatarUrl, listWithoutAvatar, saveAvatars } = setup();
  const url = 'https://pbs.twimg.com/b.jpg';
  avatarUrl.mockResolvedValueOnce(null).mockResolvedValueOnce(url);
  await service.backfill();
  expect(listWithoutAvatar).toHaveBeenCalledWith(['x']);
  expect(saveAvatars).toHaveBeenCalledExactlyOnceWith([{ id: 2, url }]);
});
