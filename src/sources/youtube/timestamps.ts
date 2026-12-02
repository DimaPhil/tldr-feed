import type { Post } from '../../domain/models.js';

export const timestampPattern = /(\[\d+:(?:[0-5]\d:)?[0-5]\d\])/u;

export function youtubeWatchUrl(post: Post): string | null {
  const url = `https://www.youtube.com/watch?v=${post.externalId}`;
  const [video] = post.media;
  return /^[\w-]{11}$/u.test(post.externalId) &&
    post.url === url &&
    post.media.length === 1 &&
    video?.contentType === 'video' &&
    video.url === url &&
    video.source.kind === 'youtube' &&
    video.source.uri === url
    ? url
    : null;
}
