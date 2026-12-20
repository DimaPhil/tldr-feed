import { type TranscriptSegment, transcriptChapters } from '../../../article/transcript.js';
import type { Channel, Post, Section } from '../../../domain/models.js';
import { youtubeWatchUrl } from '../../../sources/youtube/timestamps.js';
import { AtLink, transcriptUrl } from '../components/article.js';
import { ArticleFooter, PostHeader } from '../components/article-frame.js';
import { Layout } from '../layout.js';

interface Props {
  post: Post;
  channel: Channel;
  sections: Section[];
  segments: TranscriptSegment[];
}

/** The full transcript of a video, under the article's headings; every paragraph seeks the video. */
export function TranscriptPage({ post, channel, sections, segments }: Props) {
  const watchUrl = youtubeWatchUrl(post);
  const { language } = post.transcript ?? {};
  return (
    <Layout
      title={`Transcript: ${post.article?.title ?? channel.title}`}
      section="channels"
      head={<link rel="alternate" type="text/markdown" href={`${transcriptUrl(post)}.md`} />}
    >
      <article
        class="article transcript"
        lang={language && /^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(language) ? language : undefined}
      >
        <PostHeader post={post} channel={channel} sections={sections} current="transcript" />
        <p class="transcript-note">
          Machine transcription of the speech: names, numbers and terms may be misheard.
        </p>
        {transcriptChapters(segments, post.article).map((chapter) => (
          <section>
            {chapter.heading === null ? null : (
              <h2>
                {chapter.heading} <AtLink watchUrl={watchUrl} atMs={chapter.atMs} />
              </h2>
            )}
            {chapter.paragraphs.map(({ atMs, text, speaker }) => (
              <p>
                <AtLink watchUrl={watchUrl} atMs={atMs} />{' '}
                {speaker ? <strong>{speaker}: </strong> : null}
                {text}
              </p>
            ))}
          </section>
        ))}
        <ArticleFooter post={post} />
      </article>
    </Layout>
  );
}
