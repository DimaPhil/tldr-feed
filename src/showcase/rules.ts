import type { PipelineConfig, PublishRules } from '@tldr-feed/showcase-contract';
import type { Post } from '../domain/models.js';
import type { PostContext, RuleFacts } from '../domain/showcase.js';

/** The phrases a set of rules looks for, lowercase: what `RuleFacts.excluded` is computed for. */
export const excludedPhrases = (...rules: PublishRules[]): string[] => [
  ...new Set(
    rules.flatMap((rule) => rule.textExcludes ?? []).map((phrase) => phrase.toLowerCase()),
  ),
];

/**
 * The facts rules are decided on, from a loaded post. `ShowcaseRepo` computes the same in SQL for
 * dry runs over many posts; this is what the publisher goes by.
 */
export function ruleFactsOf(post: Post, context: PostContext, phrases: string[]): RuleFacts {
  const haystack = `${post.text} ${post.summary ?? ''}`.toLowerCase();
  return {
    postId: post.id,
    channelId: post.channelId,
    topicId: post.topic?.id ?? null,
    categoryIds: context.categoryIds,
    contentTypes: [
      ...new Set(post.media.map((media) => media.contentType)),
      ...(post.text ? (['text'] as const) : []),
    ],
    hasArticle: post.article !== null,
    // Code points, as Postgres counts them.
    chars: [...(post.summary ?? '')].length,
    excluded: phrases.filter((phrase) => haystack.includes(phrase)),
    member: context.member,
  };
}

const intersects = (wanted: number[], have: number[]) => wanted.some((id) => have.includes(id));

/**
 * Why a post is not published automatically under these rules, or null when it is. Every rule
 * that is set must hold; an empty rule set lets every post of the showcase's sources through.
 */
export function ruleMismatch(rules: PublishRules, facts: RuleFacts): string | null {
  if (!facts.member) return 'Its channel or topic is not a source of this showcase';
  const topic = facts.topicId;
  if (rules.topicAllow?.length && (topic === null || !rules.topicAllow.includes(topic)))
    return 'Its topic is not among the allowed ones';
  if (topic !== null && rules.topicDeny?.includes(topic)) return 'Its topic is excluded';
  if (rules.categoryAny?.length && !intersects(rules.categoryAny, facts.categoryIds))
    return 'It has none of the required categories';
  if (rules.categoryDeny && intersects(rules.categoryDeny, facts.categoryIds))
    return 'It has an excluded category';
  if (rules.contentTypes && !rules.contentTypes.some((type) => facts.contentTypes.includes(type)))
    return `It has no ${rules.contentTypes.join(', ')} content`;
  if (rules.requireArticle && !facts.hasArticle) return 'It has no article';
  if (rules.minChars !== undefined && facts.chars < rules.minChars)
    return `Its analysis is shorter than ${rules.minChars} characters`;
  const phrase = rules.textExcludes?.find((item) => facts.excluded.includes(item.toLowerCase()));
  if (phrase !== undefined) return `It contains the excluded phrase "${phrase}"`;
  return null;
}

/**
 * The track and extra tags the first matching mapping entry gives a post; null when none matches.
 * An entry matches when every condition it names holds.
 */
export function mappedTrack(
  pipeline: Pick<PipelineConfig, 'mapping'>,
  facts: Pick<RuleFacts, 'channelId' | 'topicId' | 'categoryIds'>,
): { trackId: string; tags: string[] } | null {
  const entry = pipeline.mapping.find(
    ({ when }) =>
      (when.channelId === undefined || when.channelId === facts.channelId) &&
      (when.topicIds === undefined ||
        (facts.topicId !== null && when.topicIds.includes(facts.topicId))) &&
      (when.categoryIds === undefined || intersects(when.categoryIds, facts.categoryIds)),
  );
  return entry ? { trackId: entry.trackId, tags: entry.tags ?? [] } : null;
}
