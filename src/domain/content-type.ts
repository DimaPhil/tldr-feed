export const CONTENT_TYPES = ['text', 'image', 'video', 'audio'] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

export type MediaContentType = Exclude<ContentType, 'text'>;

export function isContentType(value: unknown): value is ContentType {
  return CONTENT_TYPES.includes(value as ContentType);
}

export function isMediaType(type: ContentType): type is MediaContentType {
  return type !== 'text';
}

/** Maps a MIME type such as `video/mp4` to a media content type. */
export function mediaTypeFromMime(mime: string | null | undefined): MediaContentType | null {
  const prefix = mime?.split('/')[0]?.toLowerCase();
  return prefix === 'image' || prefix === 'video' || prefix === 'audio' ? prefix : null;
}
