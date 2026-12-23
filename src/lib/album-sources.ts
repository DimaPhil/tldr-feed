/**
 * Sources whose post is one message: a caption with any number of photos and videos. Its analysis
 * covers all of it, caption or not: one summary, with the article of every video below.
 */
const ALBUM_SOURCES: ReadonlySet<string> = new Set(['telegram', 'instagram']);

export function isAlbumSource(provider: string): boolean {
  return ALBUM_SOURCES.has(provider);
}
