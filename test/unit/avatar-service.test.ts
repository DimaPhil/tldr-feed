import { expect, it, vi } from 'vitest';
import type { FrameId } from '../../src/article/article.js';
import { AvatarService } from '../../src/channels/avatar-service.js';
import type { ChannelsRepo } from '../../src/db/channels-repo.js';
import type { Channel } from '../../src/domain/models.js';
import type { SourceProvider } from '../../src/sources/source-provider.js';
import { SourceRegistry } from '../../src/sources/source-registry.js';

const channel = { id: 1, provider: 'x' } as Channel;

function setup() {
  const avatarUrl = vi.fn();
  const avatarImage = vi.fn();
  const sources = new SourceRegistry([
    { id: 'x', avatarUrl } as unknown as SourceProvider,
    { id: 'telegram', avatarImage } as unknown as SourceProvider,
    { id: 'web' } as SourceProvider,
  ]);
  const add = vi.fn(async () => 'a'.repeat(64) as FrameId);
  const listWithoutAvatar = vi.fn(async () => [channel, { ...channel, id: 2 }]);
  const saveAvatars = vi.fn();
  const repo = { listWithoutAvatar, saveAvatars } as unknown as ChannelsRepo;
  const service = new AvatarService(sources, repo, { add });
  return { service, avatarUrl, avatarImage, add, listWithoutAvatar, saveAvatars };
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
  expect(listWithoutAvatar).toHaveBeenCalledWith(['x', 'telegram']);
  expect(saveAvatars).toHaveBeenCalledExactlyOnceWith([{ id: 2, url }]);
});

it('keeps a copy of a picture without a public link', async () => {
  const { service, avatarImage, add, saveAvatars } = setup();
  const data = new Uint8Array([1]);
  avatarImage.mockResolvedValue({ contentType: 'image/jpeg', data });
  await service.refresh({ ...channel, provider: 'telegram' });
  expect(add).toHaveBeenCalledWith(data);
  expect(saveAvatars).toHaveBeenCalledWith([{ id: 1, url: `/avatars/${'a'.repeat(64)}.jpg` }]);
});

it('keeps the icon when there is no picture, not a JPEG, or it cannot be fetched or stored', async () => {
  const { service, avatarImage, add, saveAvatars } = setup();
  const telegram = { ...channel, provider: 'telegram' };
  avatarImage.mockResolvedValueOnce(null);
  await service.refresh(telegram);
  avatarImage.mockResolvedValueOnce({ contentType: 'image/svg+xml', data: new Uint8Array() });
  await service.refresh(telegram);
  avatarImage.mockRejectedValueOnce(new Error('proxy down'));
  await service.refresh(telegram);
  expect(add).not.toHaveBeenCalled();
  avatarImage.mockResolvedValueOnce({ contentType: 'image/jpeg', data: new Uint8Array() });
  add.mockRejectedValueOnce(new Error('disk full'));
  await service.refresh(telegram);
  expect(saveAvatars).not.toHaveBeenCalled();
});
