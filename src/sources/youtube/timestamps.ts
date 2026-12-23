import type { Post } from '../../domain/models.js';

export const timestampPattern = /(\[\d+:(?:[0-5]\d:)?[0-5]\d\])/u;

/** Seconds of a `[m:ss]` / `[h:mm:ss]` label. */
export function timestampSeconds(label: string): number {
  return label
    .slice(1, -1)
    .split(':')
    .reduce((total, field) => total * 60 + Number(field), 0);
}

export function youtubeWatchUrl(post: Pick<Post, 'externalId' | 'url' | 'media'>): string | null {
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

/** Whether a link is the canonical page of a YouTube video, which takes a `&t=` position. */
export const isWatchUrl = (url: string): boolean =>
  /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/u.test(url);
