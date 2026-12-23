import type { DigestsRepo } from '../db/digests-repo.js';
import type { DigestClaim, DigestImage } from '../domain/digest.js';
import { UserError } from '../lib/errors.js';
import type { LlmRegistry } from '../llm/llm-registry.js';
import { imageRefsOf, splitTitle } from './citations.js';
import type { DigestImages } from './digest-images.js';
import { digestInput, digestInstructions } from './digest-prompt.js';

/** Enough to follow a story over the last days without the past outweighing today. */
const PREVIOUS_DIGESTS = 5;
const NOTHING_NEW = 'Nothing new in this section in these 24 hours.';

interface WrittenDigest {
  title: string | null;
  content: string;
  provider: string | null;
  model: string | null;
  postIds: number[];
  images: DigestImage[];
}

/** Writes one digest: gathers its posts and the previous digests, and asks the chosen agent. */
export class DigestWriter {
  constructor(
    private readonly digests: Pick<
      DigestsRepo,
      'settingsOf' | 'posts' | 'previous' | 'transcripts' | 'imageCandidates'
    >,
    private readonly llms: Pick<LlmRegistry, 'get'>,
    private readonly images: Pick<DigestImages, 'collect'>,
  ) {}

  async write(claim: DigestClaim, signal: AbortSignal): Promise<WrittenDigest> {
    const [settings, posts, previous] = await Promise.all([
      this.digests.settingsOf(claim.sectionId),
      this.digests.posts(claim),
      this.digests.previous(claim, PREVIOUS_DIGESTS),
    ]);
    if (!settings) throw new UserError('This digest is turned off (Admin → Digests)');
    const { provider, model, section } = settings;
    if (posts.length === 0)
      return {
        title: null,
        content: NOTHING_NEW,
        provider: null,
        model: null,
        postIds: [],
        images: [],
      };
    // What an earlier digest was given is at most mentioned again: its analysis is enough.
    const fresh = posts.filter((post) => post.coveredIn === null).map((post) => post.id);
    const [transcripts, images] = await Promise.all([
      this.digests.transcripts(fresh),
      this.digests.imageCandidates(fresh),
    ]);
    const answer = await this.llms.get(provider).complete({
      model,
      system: digestInstructions(settings.prompt, section),
      prompt: digestInput({
        section,
        windowEnd: claim.windowEnd,
        timeZone: settings.timeZone,
        posts,
        transcripts,
        images,
        previous,
      }),
      signal,
    });
    const { title, content } = splitTitle(answer);
    if (!content) throw new Error('The model returned only a headline');
    return {
      title,
      content,
      provider,
      model,
      postIds: posts.map((post) => post.id),
      images: await this.images.collect(images, imageRefsOf(content)),
    };
  }
}
