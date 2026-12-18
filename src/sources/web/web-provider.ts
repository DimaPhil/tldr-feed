import type { FetchedPost } from '../../domain/models.js';
import { UserError } from '../../lib/errors.js';
import type { PostPage, ResolvedChannel, SourceProvider } from '../source-provider.js';
import { webPost } from './web-mapper.js';

/**
 * Web pages saved one link at a time into collections (see `postFromLink`); nothing is fetched
 * here: Media Ingest downloads the media or extracts a page's embedded video.
 */
export class WebProvider implements SourceProvider {
  readonly id = 'web';
  readonly label = 'Web';
  readonly contentTypes = ['video', 'audio', 'image'] as const;
  readonly inputHint = 'https://… page with a video, or a media file link';
  readonly videoArticles = true;

  constructor(private readonly now: () => Date = () => new Date()) {}

  postFromLink(input: string): FetchedPost {
    return webPost(input, this.now());
  }

  resolve(): Promise<ResolvedChannel> {
    return Promise.reject(new UserError('Web pages are saved to a collection, not followed'));
  }

  /** A collection has no source to page through. */
  async fetchPage(): Promise<PostPage> {
    return { posts: [], nextCursor: null };
  }
}
